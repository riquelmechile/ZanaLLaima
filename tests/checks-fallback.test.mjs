// Checks sin trabas: zana_checks_start tolera un repo sin el workflow de checks
// (vale su CI propio) y zana_checks_status espera en el servidor (waitSeconds).
import test from 'node:test';
import assert from 'node:assert/strict';
import {Client,InMemoryTransport} from '@modelcontextprotocol/client';
import {remoteFixture,sha} from './helpers/remote-fixture.mjs';
import {createChecks,MAX_WAIT_SECONDS} from '../src/checks.mjs';
import {remoteRead,remoteWrite} from '../src/store.mjs';
import {recordActivity} from '../src/remote-state.mjs';

// fetcher del runtime: decide qué responde GitHub al dispatch del workflow y a
// la lista de workflows del repo; todo lo demás llega por HTTP al GitHub falso.
// plan.dispatch: null (pasa) | {status,message} | {network:true}.
// plan.workflows: número (total_count) | {status,message} | {body}.
function ciFetcher(plan){
  const seen=[];
  const json=(status,data)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
  const fetcher=async(url,init)=>{
    const path=typeof url==='string'||url instanceof URL?new URL(url).pathname:'';
    if(/\/actions\/workflows\/[^/]+\/dispatches$/.test(path)){
      seen.push('dispatch');
      if(plan.dispatch?.network)throw new Error('socket hang up');
      if(plan.dispatch)return json(plan.dispatch.status,{message:plan.dispatch.message});
    }
    if(path.endsWith('/actions/workflows')){
      seen.push('workflows');
      const w=plan.workflows;
      return typeof w==='number'?json(200,{total_count:w,workflows:[]}):w.body?json(200,w.body):json(w.status,{message:w.message});
    }
    return fetch(url,init);
  };
  return {fetcher,seen,plan};
}
const checkRows=()=>remoteRead(db=>db.prepare('SELECT check_id,workflow,dispatched FROM remote_checks').all());

test('dispatch 404 con corridas del CI propio: registra el check con fallback REPO_CI, asocia y llega a SUCCESS',async()=>{
  const ci=ciFetcher({dispatch:{status:404,message:'Not Found'},workflows:2});
  const f=await remoteFixture({runtimeOptions:{fetcher:ci.fetcher}});
  try{
    const {author,missionId}=await f.authorReady({green:false});
    f.api.state.workflowRuns[sha('a')]=[
      {id:11,head_sha:sha('a'),path:'.github/workflows/ci.yml',status:'in_progress',html_url:'https://github.com/o/r/actions/runs/11'},
      {id:12,head_sha:sha('b'),path:'.github/workflows/ci.yml',status:'completed',conclusion:'success'},
      {id:13,head_sha:sha('a'),status:'queued'}];
    const started=await f.call('zana_checks_start',{missionId},author);
    assert.equal(started.error,undefined,started.error);
    assert.equal(started.dispatched,false);
    assert.equal(started.fallback,'REPO_CI');
    assert.equal(started.workflow,'zana-checks.yml');
    assert.equal(started.sha,sha('a'));
    assert.deepEqual(started.associatedRuns,[{id:11,status:'in_progress',conclusion:null,url:'https://github.com/o/r/actions/runs/11'},
      {id:13,status:'queued',conclusion:null,url:null}],'solo las corridas de este SHA, de cualquier workflow');
    assert.match(started.note,/^No se pudo disparar zana-checks\.yml \(GitHub HTTP 404: Not Found\)\. Se usarán los check runs que este SHA tenga de cualquier workflow.*waitSeconds: 30\.$/);
    assert.doesNotMatch(started.note,/todavía no hay corridas/);
    assert.deepEqual(ci.seen,['dispatch','workflows']);
    // La fila guarda el workflow configurado: status no lo toma por un cambio de política.
    assert.deepEqual((await checkRows()).map(r=>({...r})),[{check_id:started.checkId,workflow:'zana-checks.yml',dispatched:0}]);
    const pending=await f.call('zana_checks_status',{checkId:started.checkId},author);
    assert.equal(pending.error,undefined,pending.error);
    assert.equal(pending.state,'PENDING');
    assert.equal(pending.waitedMs,0);
    assert.match(pending.next,/waitSeconds: 30/);
    f.api.state.green(sha('a'),'build');
    const green=await f.call('zana_checks_status',{checkId:started.checkId,waitSeconds:30},author);
    assert.equal(green.state,'SUCCESS');
    assert.equal(green.waitedMs,0,'sin PENDING no hay espera');
    assert.equal(green.next,undefined);
    assert.deepEqual(green.runs.map(r=>r.name),['build']);
  }finally{await f.cleanup();}
});

test('dispatch 422 (sin workflow_dispatch): fallback sin relajar los checks requeridos ni gatillar CHECKS_POLICY_CHANGED',async()=>{
  const ci=ciFetcher({dispatch:{status:422,message:"Workflow does not have 'workflow_dispatch' trigger"},workflows:1});
  const f=await remoteFixture({runtimeOptions:{fetcher:ci.fetcher},envExtra:{
    ZANA_REPO_CHECKS_JSON:JSON.stringify({'o/r':{workflow:'zana-python.yml',requiredChecks:['pytest']}})}});
  try{
    const {author,missionId,packet}=await f.authorReady({green:false});
    const started=await f.call('zana_checks_start',{missionId},author);
    assert.equal(started.error,undefined,started.error);
    assert.equal(started.dispatched,false);
    assert.equal(started.fallback,'REPO_CI');
    assert.equal(started.workflow,'zana-python.yml');
    assert.deepEqual(started.associatedRuns,[]);
    assert.match(started.note,/GitHub HTTP 422: Workflow does not have 'workflow_dispatch' trigger/);
    assert.match(started.note,/todavía no hay corridas sobre este SHA \(si el CI corre en pull_request, abre el PR\)/);
    // El CI propio corre, pero el check requerido del repo sigue siendo exigible.
    f.api.state.green(sha('a'),'lint');
    const missing=await f.call('zana_checks_status',{checkId:started.checkId},author);
    assert.equal(missing.error,undefined,missing.error);
    assert.equal(missing.state,'PENDING');
    assert.deepEqual(missing.missing,['pytest']);
    f.api.state.green(sha('a'),'pytest');
    assert.equal((await f.call('zana_checks_status',{checkId:started.checkId},author)).state,'SUCCESS');
    const done=await f.call('zana_complete_unit',{unitId:packet.unitId,token:packet.token,leaseGeneration:packet.leaseGeneration,
      outcome:{success:true,summary:'CI propio del repo',evidence:['pytest verde sobre '+sha('a')]}},author);
    assert.equal(done.error,undefined,done.error);
    // Un cambio real del workflow configurado sí invalida el checkId, también el del fallback.
    const changed=createChecks({github:f.runtime.github,config:{...f.runtime.config,repoChecks:{}},remoteWrite,remoteRead,
      missionContext:f.runtime.missionContext,recordActivity});
    await assert.rejects(changed.status(started.checkId),/^Error: CHECKS_POLICY_CHANGED/);
  }finally{await f.cleanup();}
});

test('repo sin ningún workflow: NO_CI accionable y ningún check registrado',async()=>{
  const ci=ciFetcher({dispatch:{status:404,message:'Not Found'},workflows:0});
  const f=await remoteFixture({runtimeOptions:{fetcher:ci.fetcher}});
  try{
    const {author,missionId}=await f.authorReady({green:false});
    const refused=await f.call('zana_checks_start',{missionId},author);
    assert.equal(refused.error,'NO_CI: o/r no tiene workflows de GitHub Actions; instala .github/workflows/zana-checks.yml (zana_bootstrap_setup lo revisa) o pide al usuario que configure CI');
    assert.deepEqual(await checkRows(),[]);
    // Instalado el workflow, el mismo start funciona: la misión no queda trabada.
    ci.plan.dispatch=null;
    const started=await f.call('zana_checks_start',{missionId},author);
    assert.equal(started.dispatched,true);
    assert.equal(started.fallback,undefined);
    assert.match(started.note,/^Dispatched zana-checks\.yml/);
  }finally{await f.cleanup();}
});

test('si la consulta de workflows falla o no se puede leer, sigue el fallback: no inventa NO_CI',async()=>{
  for(const workflows of [{status:500,message:'boom'},{status:403,message:'Resource not accessible'},{body:{}},{body:{total_count:-1}}]){
    const ci=ciFetcher({dispatch:{status:404,message:'Not Found'},workflows});
    const f=await remoteFixture({runtimeOptions:{fetcher:ci.fetcher}});
    try{
      const {author,missionId}=await f.authorReady({green:false});
      const started=await f.call('zana_checks_start',{missionId},author);
      assert.equal(started.error,undefined,JSON.stringify(workflows)+' '+started.error);
      assert.equal(started.fallback,'REPO_CI');
      assert.equal(started.dispatched,false);
      assert.deepEqual(ci.seen,['dispatch','workflows']);
      assert.equal((await checkRows()).length,1);
    }finally{await f.cleanup();}
  }
});

test('403, 5xx y red en el dispatch: CHECKS_DISPATCH_FAILED con la causa, sin fallback ni check registrado',async()=>{
  const ci=ciFetcher({dispatch:null,workflows:3});
  const f=await remoteFixture({runtimeOptions:{fetcher:ci.fetcher}});
  try{
    const {author,missionId}=await f.authorReady({green:false});
    for(const [dispatch,cause] of [
      [{status:403,message:'Resource not accessible by personal access token'},/^CHECKS_DISPATCH_FAILED: GitHub HTTP 403: Resource not accessible by personal access token; no se pudo disparar zana-checks\.yml: reintenta zana_checks_start/],
      [{status:500,message:'Server Error'},/^CHECKS_DISPATCH_FAILED: GitHub HTTP 500: Server Error; /],
      [{network:true},/^CHECKS_DISPATCH_FAILED: GitHub unreachable: socket hang up; /]]){
      ci.plan.dispatch=dispatch;
      const failed=await f.call('zana_checks_start',{missionId},author);
      assert.match(failed.error,cause);
      assert.ok(failed.error.length<300,'cabe entero en el error de la tool');
    }
    assert.deepEqual(ci.seen,['dispatch','dispatch','dispatch'],'no consulta los workflows: no es un caso de fallback');
    // Un fallo sin status ni mensaje (no viene de GitHub) tampoco cae al fallback.
    const github=Object.create(f.runtime.github);
    github.dispatchWorkflow=async()=>{throw 'sin detalle';};
    await assert.rejects(waitHarness(f,{github}).checks.start(missionId,author),/^Error: CHECKS_DISPATCH_FAILED: sin detalle; /);
    assert.deepEqual(await checkRows(),[]);
    ci.plan.dispatch=null;
    assert.equal((await f.call('zana_checks_start',{missionId},author)).dispatched,true);
  }finally{await f.cleanup();}
});

// Checks con reloj y espera inyectados sobre el mismo estado del runtime:
// cada sleep avanza el reloj falso y avisa al test.
function waitHarness(f,{toolDeadlineMs,onSleep,github=f.runtime.github}={}){
  let t=1_700_000_000_000;
  const sleeps=[];
  const checks=createChecks({github,config:{...f.runtime.config,toolDeadlineMs},remoteWrite,remoteRead,
    missionContext:f.runtime.missionContext,recordActivity,
    sleep:async ms=>{sleeps.push(ms);t+=ms;t+=(await onSleep?.(sleeps.length))??0;},now:()=>t});
  return {checks,sleeps};
}

test('waitSeconds: el servidor re-consulta y resuelve a SUCCESS en el segundo sondeo',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId}=await f.authorReady({green:false});
    const started=await f.call('zana_checks_start',{missionId},author);
    const h=waitHarness(f,{toolDeadlineMs:45_000,onSleep:n=>{if(n===1)f.api.state.green(sha('a'));}});
    const status=await h.checks.status(started.checkId,{waitSeconds:30});
    assert.equal(status.state,'SUCCESS');
    assert.deepEqual(h.sleeps,[5000]);
    assert.equal(status.waitedMs,5000);
    assert.equal(status.next,undefined);
    assert.equal(status.partial,undefined);
    assert.equal(status.headMoved,false);
    // FAILURE también corta la espera y trae el log del job.
    f.api.state.push(started.branch,sha('b'));
    const second=await f.call('zana_checks_start',{missionId},author);
    const g=waitHarness(f,{toolDeadlineMs:45_000,onSleep:n=>{if(n===2)f.api.state.red(sha('b'));}});
    const failed=await g.checks.status(second.checkId,{waitSeconds:40});
    assert.equal(failed.state,'FAILURE');
    assert.deepEqual(g.sleeps,[5000,5000]);
    assert.equal(failed.waitedMs,10_000);
    assert.ok(failed.failures[0].logTail.some(l=>l.includes('expected 2 got 3')));
  }finally{await f.cleanup();}
});

test('waitSeconds respeta el tope de 40 s y el deadline de la tool menos su margen',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId}=await f.authorReady({green:false});
    const {checkId}=await f.call('zana_checks_start',{missionId},author);
    assert.equal(MAX_WAIT_SECONDS,40);
    // [deadline de tool, waitSeconds, esperas esperadas]
    for(const [toolDeadlineMs,waitSeconds,expected] of [
      [300_000,40,[5000,5000,5000,5000,5000,5000,5000,5000]], // tope de 40 s aunque el deadline dé más
      [undefined,40,[5000,5000,5000,5000,5000,5000,5000,5000]], // deadline por defecto (45 s) menos 5 s
      [20_000,40,[5000,5000,5000]], // 20 s de tool: la espera se corta a los 15 s
      [12_000,30,[5000,2000]], // el último tramo se acorta para no pasarse
      [45_000,7,[5000,2000]],
      [5_000,40,[]], // sin margen no hay espera
      [45_000,0,[]]]){
      const h=waitHarness(f,{toolDeadlineMs});
      const status=await h.checks.status(checkId,{waitSeconds});
      assert.deepEqual(h.sleeps,expected,toolDeadlineMs+'/'+waitSeconds);
      assert.equal(status.state,'PENDING');
      assert.equal(status.waitedMs,expected.reduce((a,b)=>a+b,0));
      assert.match(status.next,/waitSeconds: 30/);
      assert.equal(status.partial,undefined,'la espera deja tiempo para las lecturas finales');
      assert.equal(status.branchHead,sha('a'));
    }
    // Si el reloj se pasa del deadline durante la espera, responde parcial en vez de colgarse:
    // el último PENDING leído (no UNKNOWN), con lo que no alcanzó a leer en `partial`.
    const late=waitHarness(f,{toolDeadlineMs:45_000,onSleep:()=>60_000});
    const cut=await late.checks.status(checkId,{waitSeconds:30});
    assert.equal(cut.state,'PENDING');
    assert.deepEqual(late.sleeps,[5000]);
    assert.deepEqual(cut.partial,['check-runs','branch-head']);
    assert.equal(cut.headMovedReason,'branch head read exceeded the tool deadline');
    assert.match(cut.next,/waitSeconds: 30/);
  }finally{await f.cleanup();}
});

test('waitSeconds: un fallo de GitHub al re-consultar conserva el último PENDING y lo dice',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId}=await f.authorReady({green:false});
    const {checkId}=await f.call('zana_checks_start',{missionId},author);
    let reads=0;
    const github=Object.create(f.runtime.github);
    github.checkRuns=async(...args)=>{
      if(++reads>1)throw new Error('GitHub HTTP 502: Bad Gateway');
      return f.runtime.github.checkRuns(...args);
    };
    const h=waitHarness(f,{toolDeadlineMs:45_000,github});
    const status=await h.checks.status(checkId,{waitSeconds:30});
    assert.equal(status.state,'PENDING');
    assert.equal(status.waitError,'GitHub HTTP 502: Bad Gateway');
    assert.deepEqual(h.sleeps,[5000],'no sigue sondeando un GitHub que falla');
    assert.equal(status.waitedMs,5000);
    // Sin espera, el mismo fallo en la primera lectura se propaga como siempre.
    await assert.rejects(h.checks.status(checkId),/GitHub HTTP 502/);
  }finally{await f.cleanup();}
});

test('waitSeconds inválido y checkId desconocido: errores con código y qué hacer',async()=>{
  const f=await remoteFixture();let server,client;
  try{
    const {author,missionId}=await f.authorReady({green:false});
    const {checkId}=await f.call('zana_checks_start',{missionId},author);
    for(const waitSeconds of [41,-1,1.5,'30',null,Number.NaN])
      assert.match((await f.call('zana_checks_status',{checkId,waitSeconds},author)).error,
        /^INVALID_WAIT: waitSeconds debe ser un entero entre 0 y 40/,String(waitSeconds));
    assert.equal((await f.call('zana_checks_status',{checkId,waitSeconds:0},author)).state,'PENDING');
    assert.equal((await f.call('zana_checks_status',{checkId:'00000000-0000',waitSeconds:30},author)).error,
      'UNKNOWN_CHECK: checkId desconocido; llama zana_checks_start o zana_review_request (que inicia los checks solo)');
    // Por MCP real: el esquema publica waitSeconds (0-40), la descripción lo recomienda y zod rechaza 41.
    server=f.runtime.createServer(async()=>author);
    client=new Client({name:'checks-wait-schema',version:'1.0'});
    const [ct,st]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st),client.connect(ct)]);
    const tools=(await client.listTools()).tools;
    const tool=tools.find(t=>t.name==='zana_checks_status');
    assert.match(tool.description,/waitSeconds: 30/);
    assert.equal(tool.inputSchema.properties.waitSeconds.maximum,40);
    assert.equal(tool.inputSchema.properties.waitSeconds.minimum,0);
    assert.deepEqual(tool.inputSchema.required,['checkId']);
    assert.match(tools.find(t=>t.name==='zana_checks_start').description,/REPO_CI.*NO_CI/);
    const over=await client.callTool({name:'zana_checks_status',arguments:{checkId,waitSeconds:41}});
    assert.equal(over.isError,true);
    assert.doesNotMatch(over.content[0].text,/INVALID_WAIT/,'lo rechaza el esquema, antes del handler');
    const ok=await client.callTool({name:'zana_checks_status',arguments:{checkId}});
    assert.equal(ok.isError,undefined,JSON.stringify(ok.content));
    assert.equal(ok.structuredContent.state,'PENDING');
    // Espera real por la tool (1 s): el check queda verde justo después de la primera lectura.
    const readRuns=f.runtime.github.checkRuns.bind(f.runtime.github);
    let reads=0;
    f.runtime.github.checkRuns=async(...args)=>{
      const runs=await readRuns(...args);
      if(++reads===1)f.api.state.green(sha('a'));
      return runs;
    };
    const waited=await client.callTool({name:'zana_checks_status',arguments:{checkId,waitSeconds:1}});
    assert.equal(waited.structuredContent.state,'SUCCESS',JSON.stringify(waited.content));
    assert.equal(reads,2);
    assert.ok(waited.structuredContent.waitedMs>=900&&waited.structuredContent.waitedMs<10_000,String(waited.structuredContent.waitedMs));
  }finally{await client?.close();await server?.close();await f.cleanup();}
});
