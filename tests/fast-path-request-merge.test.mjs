// Vía rápida (0.11): zana_review_request = "terminé" (inicia y espera los checks, completa la
// unidad de código y emite el ticket) y zana_merge cierra y archiva la misión sola.
import test from 'node:test';
import assert from 'node:assert/strict';
import {remoteFixture,readDiff,sha,AUTHOR_TOKEN} from './helpers/remote-fixture.mjs';
import {makePlan} from './helpers/plan-fixture.mjs';
import {readState,remoteRead,remoteWrite,transact} from '../src/store.mjs';
import {operations} from '../src/actions.mjs';
import {createReview} from '../src/remote-review.mjs';

const gh={repo:'o/r',base:'main'};
const LENSES=['risk','readability','reliability','resilience'];
const one={objective:'Agregar sum(a,b) con su test',
  units:[{id:'code',effect:'READ',code:true,instruction:'Implementar sum y su test'}]};
const summary={done:'Agregada sum(a,b) con su test y revisada',decisions:[{topic:'suma',body:'sum vive en src/sum.mjs'}],
  conventions:[],pending:[],keyFiles:['src/sum.mjs']};
const unit=async id=>(await readState())?.units.find(u=>u.id===id)??null;
const tickets=()=>remoteRead(db=>db.prepare('SELECT COUNT(*) n FROM review_tickets').get().n);
const summaryBody=id=>remoteRead(db=>db.prepare("SELECT body FROM project_memory WHERE mission_id=? AND kind='summary' ORDER BY seq DESC LIMIT 1").get(id)?.body);
const archivedUnits=id=>remoteRead(db=>JSON.parse(db.prepare('SELECT snapshot FROM mission_archive WHERE mission_id=?').get(id).snapshot).units);

// Misión con la unidad de código RUNNING de la sesión autora, rama con un commit y (si se pide) PR abierto.
async function open(f,{spec=one,extra={},author=null,pr=7,commit='a',pull=true,green=false}={}){
  author??=await f.session();
  const init=await f.call('zana_mission_init',{spec,github:gh,...extra},author);
  assert.equal(init.error,undefined,init.error);
  // Sirve con y sin arranque automático de la unidad en zana_mission_init.
  if((await unit('code')).status!=='RUNNING')assert.equal((await f.call('zana_start_batch',{},author)).error,undefined);
  f.api.state.push(init.github.branch,sha(commit));
  if(green)f.api.state.green(sha(commit));
  if(pull)f.api.state.openPull(init.github.branch,pr);
  return {author,init,missionId:init.id,branch:init.github.branch};
}
async function approve(f,ticket){
  const reviewer=await f.session();
  assert.equal((await f.call('zana_review_claim',{ticket},reviewer)).state,'CLAIMED');
  await readDiff(f.call,ticket,reviewer);
  for(const lens of LENSES)assert.equal((await f.call('zana_review_lens_submit',
    {ticket,lens,findings:[],evidence:['Diff completo revisado']},reviewer)).error,undefined);
  const done=await f.call('zana_review_finalize',{ticket,execution:'SEQUENTIAL_SAME_CONVERSATION'},reviewer);
  assert.equal(done.event,'APPROVE',done.error);
  return reviewer;
}
// Hasta el APPROVE: misión, PR con checks verdes, ticket por la vía rápida y revisión.
async function approved(f,options={}){
  const m=await open(f,{green:true,...options});
  const t=await f.call('zana_review_request',{missionId:m.missionId},m.author);
  assert.equal(t.error,undefined,t.error);
  assert.match(t.ticket,/^ZR-/);
  return {...m,t,reviewer:await approve(f,t.ticket)};
}
// Corrida de proyecto del cliente sobre un plan aprobado (como tests/project-run-hooks.test.mjs).
async function projectRun(f){
  f.owner=await f.session();
  let w=await f.call('zana_workspace_create',{idea:'Crear un sistema de hitos extensible'},f.owner);
  w=await f.call('zana_workspace_update',{workspaceId:w.workspaceId,expectedVersion:0,
    answers:{goal:'Gestionar hitos',users:'Equipos',platform:'Web',features:'Planes',data:'Sin secretos'}},f.owner);
  w=await f.call('zana_workspace_update',{workspaceId:w.workspaceId,expectedVersion:1,plan:makePlan(w.brief)},f.owner);
  const a=await f.call('zana_plan_approval_request',{workspaceId:w.workspaceId,expectedVersion:w.version},f.owner);
  f.runtime.planApproval.decide({approvalId:a.approvalId,decision:'allow',passwordOk:true});
  const started=await f.call('zana_project_run_start',{workspaceId:w.workspaceId,...gh},f.owner);
  assert.equal(started.created,true,started.error);
  return started;
}

test('request sin PR: NO_PULL_REQUEST dice cómo abrirlo y no gasta nada',async()=>{
  const f=await remoteFixture();
  try{
    const m=await open(f,{pull:false,green:true});
    const r=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    assert.match(r.error,/^NO_PULL_REQUEST: .*create_pull_request \(head zana\/[0-9a-f-]+, base main\) y vuelve a llamar zana_review_request/);
    assert.equal(await tickets(),0);
    assert.equal((await unit('code')).status,'RUNNING');
  }finally{await f.cleanup();}
});

test('request inicia los checks, sondea y responde CHECKS_PENDING sin ticket ni ronda',async()=>{
  let clock=1_000_000;const sleeps=[];
  const f=await remoteFixture({runtimeOptions:{reviewPoll:{sleep:async ms=>{sleeps.push(ms);clock+=ms;},now:()=>clock}}});
  try{
    const m=await open(f);
    const first=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    assert.equal(first.error,undefined,first.error);
    // 0.11.1: CHECKS_PENDING trae cuántos check runs tiene el SHA y la nota de checks.start.
    assert.deepEqual({...first,checkId:null,note:null},{ticket:null,state:'CHECKS_PENDING',checkId:null,sha:sha('a'),retryAfterSeconds:20,
      runs:0,note:null,hint:'vuelve a llamar zana_review_request'});
    assert.match(first.note,/^Dispatched /);
    assert.match(first.checkId,/^[0-9a-f-]{36}$/);
    assert.equal(f.api.state.dispatches.length,1,'el servidor despachó el workflow de checks');
    assert.deepEqual(sleeps,[5000,5000,5000,5000,5000,5000],'sondea cada 5 s hasta 30 s');
    assert.equal(await tickets(),0);
    assert.equal((await readState()).reviewCount||0,0,'no consume ronda');
    assert.equal((await unit('code')).status,'RUNNING');
    // La segunda llamada no vuelve a despachar: usa el check ya registrado para ese SHA.
    const second=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    assert.equal(second.state,'CHECKS_PENDING');
    assert.equal(second.checkId,first.checkId);
    assert.equal(f.api.state.dispatches.length,1);
    // Solo checks saltados: sigue pendiente y dice por qué.
    f.api.state.checkRuns[sha('a')]=[{name:'check',status:'completed',conclusion:'skipped',head_sha:sha('a')}];
    assert.match((await f.call('zana_review_request',{missionId:m.missionId},m.author)).note,/ninguno lo probó/);
    // Los checks terminan verdes durante la espera: sale el ticket en la misma llamada.
    f.api.state.checkRuns={};
    sleeps.length=0;
    const original=f.runtime.checks.verdict;
    let reads=0;
    f.runtime.checks.verdict=async(...args)=>{if(++reads===2)f.api.state.green(sha('a'));return original(...args);};
    const ticket=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    f.runtime.checks.verdict=original;
    assert.match(ticket.ticket,/^ZR-/,JSON.stringify(ticket));
    assert.deepEqual(sleeps,[5000],'una sola espera: el segundo sondeo ya vio verde');
    assert.deepEqual(ticket.completedUnits,['code']);
    assert.deepEqual((await unit('code')).result.evidence,[sha('a'),first.checkId]);
  }finally{await f.cleanup();}
});

test('request: la rama se movió al despachar y un deadline corto no sondea',async()=>{
  const sleeps=[];
  const f=await remoteFixture({envExtra:{ZANA_TOOL_DEADLINE_MS:'5000'},runtimeOptions:{reviewPoll:{sleep:async ms=>{sleeps.push(ms);}}}});
  try{
    const m=await open(f);
    const start=f.runtime.checks.start;
    f.runtime.checks.start=async()=>({checkId:'check-en-otro-head',sha:sha('b')});
    assert.deepEqual(await f.call('zana_review_request',{missionId:m.missionId},m.author),
      {ticket:null,state:'CHECKS_PENDING',checkId:'check-en-otro-head',sha:sha('b'),retryAfterSeconds:20,hint:'vuelve a llamar zana_review_request'});
    f.runtime.checks.start=start;
    const r=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    assert.equal(r.state,'CHECKS_PENDING');
    assert.deepEqual(sleeps,[],'sin margen dentro del deadline de la tool no se espera');
    // Un error de checks.start se propaga tal cual (por ejemplo NO_CI).
    await remoteWrite(db=>db.exec('DELETE FROM remote_checks'));
    f.runtime.checks.start=async()=>{throw new Error('NO_CI: o/r no tiene workflows de GitHub Actions');};
    assert.match((await f.call('zana_review_request',{missionId:m.missionId},m.author)).error,/^NO_CI: /);
    f.runtime.checks.start=start;
  }finally{await f.cleanup();}
});

test('request con checks rojos: CHECKS_FAILED con logTail, sin ticket ni ronda',async()=>{
  const f=await remoteFixture();
  try{
    const m=await open(f);
    const pending=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    assert.equal(pending.state,'CHECKS_PENDING');
    f.api.state.red(sha('a'));
    const failed=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    assert.equal(failed.error,undefined,failed.error);
    assert.deepEqual([failed.ticket,failed.state,failed.checkId,failed.sha],[null,'CHECKS_FAILED',pending.checkId,sha('a')]);
    assert.equal(failed.failures[0].name,'test');
    assert.ok(failed.failures[0].logTail.some(l=>l.includes('expected 2 got 3')),JSON.stringify(failed.failures));
    assert.match(failed.hint,/un commit por job/);
    assert.equal(JSON.stringify(failed).includes(AUTHOR_TOKEN),false,'el log sale redactado');
    assert.equal(await tickets(),0);
    assert.equal((await readState()).reviewCount||0,0);
    assert.equal((await unit('code')).status,'RUNNING');
    // Rojo sin ningún check registrado para ese SHA (CI disparado por el push): nombre y URL, sin log.
    await remoteWrite(db=>db.exec('DELETE FROM remote_checks'));
    const bare=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    assert.deepEqual([bare.state,bare.checkId,bare.failures.length,bare.failures[0].name],['CHECKS_FAILED',null,1,'test']);
    assert.match(bare.failures[0].logTail[0],/sin log/);
    assert.equal(f.api.state.dispatches.length,1,'un rojo no despacha otra corrida');
  }finally{await f.cleanup();}
});

test('request con checks verdes completa la unidad sola (también con el lease vencido) y emite el ticket',async()=>{
  const f=await remoteFixture();
  try{
    const m=await open(f,{green:true});
    await transact(mission=>{
      mission.units.find(u=>u.id==='code').run.expiresAt=new Date(Date.now()-60_000).toISOString();
      mission.revision++;return mission;
    });
    const t=await f.call('zana_review_request',{missionId:m.missionId},m.author);
    assert.equal(t.error,undefined,t.error);
    assert.match(t.ticket,/^ZR-/);
    assert.deepEqual(t.completedUnits,['code']);
    assert.ok(t.next.length<=300&&/zana_merge si fue APPROVE, zana_correction_start si pidió cambios/.test(t.next),t.next);
    const code=await unit('code');
    assert.equal(code.status,'DONE');
    assert.equal(code.result.summary,'Completada por zana_review_request: checks verdes sobre aaaaaaa');
    assert.deepEqual(code.result.evidence,[sha('a')]);
    assert.equal((await readState()).reviewCount,1);
    assert.equal(f.api.state.dispatches.length,0,'con checks verdes no se despacha nada');
    // La revisora sigue en solo lectura.
    const reviewer=await approve(f,t.ticket);
    assert.match((await f.call('zana_review_request',{missionId:m.missionId},reviewer)).error,/REVIEWER_READ_ONLY/);
  }finally{await f.cleanup();}
});

test('request no completa trabajo ajeno: otra sesión con lease vigente y autora reemplazada por adopción',async()=>{
  const f=await remoteFixture();
  try{
    const m=await open(f,{green:true});
    const other=await f.session();
    const held=await f.call('zana_review_request',{missionId:m.missionId},other);
    assert.match(held.error,/^UNIT_STILL_RUNNING: code sigue RUNNING y esta sesión no la puede completar/);
    assert.equal((await unit('code')).status,'RUNNING');
    assert.equal(await tickets(),0);
    // El lease vence y otra conversación adopta: la sesión vieja ya no revive ni completa la unidad.
    await transact(mission=>{
      mission.units.find(u=>u.id==='code').run.expiresAt=new Date(Date.now()-60_000).toISOString();
      mission.revision++;return mission;
    });
    assert.equal((await f.call('zana_mission_adopt',{missionId:m.missionId},other)).adopted,true);
    assert.match((await f.call('zana_review_request',{missionId:m.missionId},m.author)).error,/^UNIT_STILL_RUNNING: /);
    // La que adoptó retoma la unidad sin lease vigente, la completa y recibe el ticket.
    const t=await f.call('zana_review_request',{missionId:m.missionId},other);
    assert.equal(t.error,undefined,t.error);
    assert.deepEqual(t.completedUnits,['code']);
    // zana_complete_unit manual sigue valiendo: sin unidad RUNNING no hay nada que completar.
    assert.equal((await unit('code')).status,'DONE');
  }finally{await f.cleanup();}
});

test('request sin el helper del runtime: completa la unidad propia con lease vigente, nunca una vencida',async()=>{
  const f=await remoteFixture();
  try{
    const m=await open(f,{green:true});
    const {github,reviewerGithub,config,checks,missionContext}=f.runtime;
    const bare=createReview({github,reviewerGithub,config,checks,remoteWrite,remoteRead,transact,missionContext});
    const expiresAt=(await unit('code')).run.expiresAt;
    const lease=at=>transact(mission=>{mission.units.find(u=>u.id==='code').run.expiresAt=at;mission.revision++;return mission;});
    await lease(new Date(Date.now()-60_000).toISOString());
    await assert.rejects(bare.request(m.missionId,m.author),
      /UNIT_STILL_RUNNING: code sigue RUNNING y esta sesión no la puede completar: .*zana_recover_expired/);
    assert.equal(await tickets(),0);
    await lease(expiresAt);
    const t=await bare.request(m.missionId,m.author);
    assert.deepEqual(t.completedUnits,['code']);
    assert.equal((await unit('code')).status,'DONE');
  }finally{await f.cleanup();}
});

test('merge cierra, archiva y devuelve next de la corrida; reintento, close y archive idempotentes',async()=>{
  const f=await remoteFixture();
  try{
    await projectRun(f);
    const m=await approved(f,{author:f.owner,extra:{milestone:{id:'core',final:true}}});
    const merged=await f.call('zana_merge',{missionId:m.missionId,summary},f.owner);
    assert.equal(merged.error,undefined,merged.error);
    assert.deepEqual([merged.state,merged.run.recorded,merged.closed,merged.archived,merged.autoClose],['MERGED',true,true,true,undefined]);
    assert.equal(merged.next.status,'READY_TO_DELIVER');
    assert.ok(merged.next.board&&Array.isArray(merged.next.ready),'next trae tablero y ready');
    assert.deepEqual(merged.next,await f.call('zana_project_next',{repo:'o/r'},f.owner));
    assert.equal(await readState(),null,'el slot quedó libre');
    assert.ok((await summaryBody(m.missionId)).startsWith('[hito core parte 1] '+summary.done));
    assert.equal(await remoteRead(db=>db.prepare("SELECT COUNT(*) n FROM project_memory WHERE mission_id=? AND kind='decision' AND topic='suma'").get(m.missionId).n),1);
    // Reintento: no vuelve a fusionar ni a registrar el hito.
    const again=await f.call('zana_merge',{missionId:m.missionId},f.owner);
    assert.deepEqual([again.state,again.already,again.merged,again.pullNumber,again.headSha,again.mergeCommitSha],
      ['MERGED',true,true,7,sha('a'),sha('9')]);
    assert.deepEqual(again.run,{recorded:true,already:true});
    assert.deepEqual([again.closed,again.archived],[true,true]);
    assert.equal(again.next.status,'READY_TO_DELIVER');
    assert.equal(f.api.state.merges.length,1);
    // close y archive después del autocierre: éxito idempotente; el resumen del merge no se reemplaza.
    const closed=await f.call('zana_mission_close',{summary:{...summary,done:'Otro resumen que no debe reemplazar al del merge'}},f.owner);
    assert.deepEqual(closed,{id:m.missionId,status:'CLOSED',already:true,archived:true});
    assert.ok((await summaryBody(m.missionId)).startsWith('[hito core parte 1] '+summary.done));
    assert.deepEqual(await f.call('zana_mission_archive',{},f.owner),{archived:true,missionId:m.missionId,already:true});
    // Otro cliente no toca la misión de la corrida ni queda marcado como escritor.
    const foreign=await f.session('zana-chatgpt','cliente-b');
    assert.match((await f.call('zana_mission_close',{summary},foreign)).error,/RUN_OTHER_CLIENT/);
    assert.equal((await f.call('zana_session_status',{},foreign)).writerMarked,false);
  }finally{await f.cleanup();}
});

test('merge sin summary guarda uno sintético; con texto va a done; summary inválido no intenta el merge',async()=>{
  const f=await remoteFixture();
  try{
    const a=await approved(f);
    const bad=await f.call('zana_merge',{missionId:a.missionId,summary:'muy corto'},a.author);
    assert.match(bad.error,/^SUMMARY_INVALID: .*no se intentó el merge/);
    assert.match((await f.call('zana_merge',{missionId:a.missionId,summary:{...summary,
      pending:[{topic:'hito: core',body:'suplantación'}]}},a.author)).error,/^RESERVED_TOPIC: /);
    assert.equal(f.api.state.merges.length,0);
    const merged=await f.call('zana_merge',{missionId:a.missionId},a.author);
    assert.deepEqual([merged.state,merged.closed,merged.archived,'next' in merged,'run' in merged],['MERGED',true,true,false,false]);
    const synthetic=await summaryBody(a.missionId);
    assert.match(synthetic,/^PR #7 fusionado \(999999999999\)\. Objetivo: Agregar sum\(a,b\) con su test\nArchivos clave: x$/);
    assert.deepEqual((await archivedUnits(a.missionId)).map(u=>u.status),['DONE']);
    // La revisora no reemplaza el resumen; la autora sí reemplaza el sintético con zana_mission_close.
    assert.match((await f.call('zana_mission_close',{summary},a.reviewer)).error,/REVIEWER_READ_ONLY/);
    const closed=await f.call('zana_mission_close',{summary},a.author);
    assert.deepEqual([closed.already,closed.status,closed.archived,closed.memory.superseded],[true,'CLOSED',true,1]);
    assert.ok((await summaryBody(a.missionId)).startsWith(summary.done));
    assert.equal((await f.call('zana_mission_close',{summary},a.author)).memory,undefined,'el segundo close ya no escribe');
    assert.equal((await f.call('zana_mission_archive',{},a.author)).already,true);
    // Segunda misión en el mismo slot: el resumen llega como texto.
    const b=await approved(f,{pr:8,commit:'b'});
    const text='Segunda entrega: sum acepta decimales y trae su test';
    const second=await f.call('zana_merge',{missionId:b.missionId,summary:text},b.author);
    assert.deepEqual([second.state,second.closed,second.archived],['MERGED',true,true]);
    assert.equal(await summaryBody(b.missionId),text+'\nArchivos clave: x');
    assert.deepEqual(await f.call('zana_mission_close',{summary},b.author),{id:b.missionId,status:'CLOSED',already:true,archived:true});
  }finally{await f.cleanup();}
});

test('un fallo del autocierre no esconde el MERGED y el reintento termina lo pendiente',async()=>{
  const f=await remoteFixture();
  const archive=operations.archive;
  try{
    // Una unidad que no es de código quedó sin terminar: el merge es real y el cierre se informa.
    const m=await approved(f,{spec:f.spec});
    const merged=await f.call('zana_merge',{missionId:m.missionId},m.author);
    assert.equal(merged.error,undefined,merged.error);
    assert.deepEqual([merged.state,merged.merged,merged.closed,merged.archived,merged.autoClose.ok],['MERGED',true,false,false,false]);
    assert.match(merged.autoClose.reason,/^UNITS_NOT_DONE: notes /);
    assert.equal((await readState()).status||'ACTIVE','ACTIVE');
    assert.equal(await summaryBody(m.missionId),undefined,'un cierre fallido no guarda resumen');
    const notes=(await f.call('zana_start_batch',{},m.author)).packets.find(p=>p.unitId==='notes');
    assert.equal((await f.call('zana_complete_unit',{unitId:'notes',token:notes.token,leaseGeneration:notes.leaseGeneration,
      outcome:{success:true,summary:'notas listas',evidence:['resumen entregado']}},m.author)).error,undefined);
    // El archivo falla una vez: queda CLOSED, MERGED sigue siendo la respuesta.
    operations.archive=async()=>{throw new Error('ARCHIVE_DOWN: disco lleno');};
    const half=await f.call('zana_merge',{missionId:m.missionId},m.author);
    assert.deepEqual([half.state,half.already,half.closed,half.archived,half.autoClose.ok],['MERGED',true,true,false,false]);
    assert.match(half.autoClose.reason,/ARCHIVE_DOWN/);
    assert.equal((await readState()).status,'CLOSED');
    operations.archive=archive;
    // Cerrada pero no archivada: close responde already y reemplaza el resumen sintético.
    const closed=await f.call('zana_mission_close',{summary},m.author);
    assert.deepEqual([closed.already,closed.archived,closed.memory.superseded],[true,false,1]);
    const done=await f.call('zana_merge',{missionId:m.missionId},m.author);
    assert.deepEqual([done.state,done.already,done.closed,done.archived,done.autoClose],['MERGED',true,true,true,undefined]);
    assert.equal(await readState(),null);
    assert.equal(f.api.state.merges.length,1);
    // Sin misión activa ni archivo (estado imposible en operación normal): se informa, no se rompe.
    await remoteWrite(db=>db.prepare('DELETE FROM mission_archive WHERE mission_id=?').run(m.missionId));
    const lost=await f.call('zana_merge',{missionId:m.missionId},m.author);
    assert.equal(lost.state,'MERGED');
    assert.match(lost.autoClose.reason,/^MISSION_NOT_ACTIVE: /);
  }finally{operations.archive=archive;await f.cleanup();}
});

test('merge con el deadline mínimo de tool (5 s) igual cierra y archiva',async()=>{
  const f=await remoteFixture({envExtra:{ZANA_TOOL_DEADLINE_MS:'5000'}});
  try{
    const m=await approved(f);
    const merged=await f.call('zana_merge',{missionId:m.missionId,summary},m.author);
    assert.deepEqual([merged.state,merged.closed,merged.archived],['MERGED',true,true],JSON.stringify(merged.autoClose));
    assert.equal(await readState(),null);
  }finally{await f.cleanup();}
});

test('merge sin tiempo para cerrar responde MERGED con autoClose DEADLINE y una salida recuperable',async()=>{
  const f=await remoteFixture({envExtra:{ZANA_TOOL_DEADLINE_MS:'5000'}});
  const realNow=Date.now;let skew=0;
  try{
    const m=await approved(f);
    // El merge real consume casi todo el plazo: el reloj avanza 4 s cuando GitHub responde.
    Date.now=()=>realNow()+skew;
    const merge=f.runtime.github.merge.bind(f.runtime.github);
    f.runtime.github.merge=async(...args)=>{const r=await merge(...args);skew=4000;return r;};
    const merged=await f.call('zana_merge',{missionId:m.missionId,summary},m.author);
    assert.deepEqual([merged.state,merged.closed,merged.archived],['MERGED',false,false]);
    assert.match(merged.autoClose.reason,/^DEADLINE: .*repite zana_merge .*zana_mission_close y zana_mission_archive/);
    assert.equal((await readState()).status||'ACTIVE','ACTIVE');
    // La salida manual funciona.
    skew=0;
    assert.equal((await f.call('zana_mission_close',{summary},m.author)).error,undefined);
    assert.equal((await f.call('zana_mission_archive',{},m.author)).error,undefined);
    assert.equal(await readState(),null);
  }finally{Date.now=realNow;await f.cleanup();}
});

test('hito sin registrar: no se cierra la misión y el reintento pide reconciliar',async()=>{
  const f=await remoteFixture();
  try{
    await projectRun(f);
    const m=await approved(f,{author:f.owner,extra:{milestone:{id:'core',final:true}}});
    const merge=f.runtime.github.merge.bind(f.runtime.github),pull=f.runtime.github.pull.bind(f.runtime.github);
    f.runtime.github.merge=async(...args)=>({...await merge(...args),sha:null});
    f.runtime.github.pull=async(...args)=>({...await pull(...args),merge_commit_sha:null});
    const merged=await f.call('zana_merge',{missionId:m.missionId,summary},f.owner);
    assert.deepEqual([merged.state,merged.run.recorded,merged.run.reason,merged.closed,merged.archived],
      ['MERGED',false,'MERGE_SHA_UNKNOWN',false,false]);
    assert.match(merged.autoClose.reason,/^RUN_NOT_RECORDED: .*zana_project_reconcile/);
    assert.equal(merged.next.status,'ACTIVE','next informa la corrida aunque el cierre quede pendiente');
    assert.equal((await readState()).status||'ACTIVE','ACTIVE');
    const again=await f.call('zana_merge',{missionId:m.missionId,summary},f.owner);
    assert.deepEqual([again.state,again.already,again.closed],['MERGED',true,false]);
    assert.deepEqual(again.run,{recorded:false,reason:'RECONCILE_REQUIRED'});
    assert.equal(f.api.state.merges.length,1);
  }finally{await f.cleanup();}
});

test('una unidad de corrección que nunca se usó no impide el cierre automático',async()=>{
  const f=await remoteFixture();
  try{
    const m=await approved(f);
    // APPROVE con conversaciones abiertas: se agrega fix-threads-*; el usuario las resuelve a mano.
    f.api.state.threads['7']=[false];
    const corr=await f.call('zana_correction_start',{missionId:m.missionId},m.author);
    assert.equal(corr.error,undefined,corr.error);
    f.api.state.threads['7']=[true];
    const merged=await f.call('zana_merge',{missionId:m.missionId,summary},m.author);
    assert.deepEqual([merged.state,merged.closed,merged.archived,merged.autoClose],['MERGED',true,true,undefined]);
    const fix=(await archivedUnits(m.missionId)).find(u=>u.id===corr.unitId);
    assert.equal(fix.status,'DONE');
    assert.match(fix.result.summary,/^Cerrada por zana_merge: PR #7 fusionado$/);
    assert.deepEqual(fix.result.evidence,[sha('9')]);
  }finally{await f.cleanup();}
});
