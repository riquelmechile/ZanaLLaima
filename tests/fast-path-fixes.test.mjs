// Correcciones de la revisión independiente de la vía rápida 0.11: el init valida antes de estacionar y no
// pierde trabajo entregado, solo la autora maneja unidades y resúmenes, zana_review_request no emite sobre
// un head que se movió ni se queda sin salida en CHECKS_PENDING, y zana_merge dice la verdad del cierre.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {remoteFixture,readDiff,sha} from './helpers/remote-fixture.mjs';
import {makePlan} from './helpers/plan-fixture.mjs';
import {remoteRead,remoteWrite,readState,transact} from '../src/store.mjs';
import {loadRun} from '../src/project-run-store.mjs';
import {GitHubApiError} from '../src/github-api.mjs';

const gh={repo:'o/r',base:'main'};
const fast={spec:{objective:'Agregar una función pequeña con su test'},github:gh};
const LENSES=['risk','readability','reliability','resilience'];
const errText=r=>r.error??r.raw?.content?.[0]?.text??r.content?.[0]?.text??'';
const isErr=r=>Boolean(r.error||r.isError);
const write=(f,m,s)=>f.call('zana_ds_github',{operation:'create_or_update_file',missionId:m.id,
  arguments:{owner:'o',repo:'r',branch:'zana/'+m.id,path:'src/a.mjs',content:'x',message:'m'}},s);
const unit=async id=>(await readState())?.units.find(u=>u.id===id)??null;
const tickets=()=>remoteRead(db=>db.prepare('SELECT COUNT(*) n FROM review_tickets').get().n);
const summaryBody=id=>remoteRead(db=>db.prepare("SELECT body FROM project_memory WHERE mission_id=? AND kind='summary' ORDER BY seq DESC LIMIT 1").get(id)?.body);
const slotAudit=()=>remoteRead(db=>db.prepare("SELECT mission_id,outcome FROM remote_audit WHERE tool='zana_mission_init.slot' ORDER BY seq").all()
  .map(r=>[r.mission_id,r.outcome]));
// Deja a la misión sin actividad desde hace `hours` horas.
const age=(id,hours=7)=>remoteWrite(db=>{
  const old=new Date(Date.now()-hours*3_600_000).toISOString();
  db.prepare('UPDATE active_mission SET updated_at=? WHERE id=?').run(old,id);
  db.prepare('UPDATE remote_activity SET created_at=? WHERE mission_id=?').run(old,id);
  db.prepare('UPDATE review_tickets SET updated_at=? WHERE mission_id=?').run(old,id);
  db.prepare('UPDATE remote_audit SET at=? WHERE mission_id=?').run(old,id);
});
const busy=(id,extra='')=>new RegExp('^MISSION_ACTIVE: '+id+' en o/r, última actividad \\d{4}-\\d\\d-\\d\\dT[0-9:.]+Z'+extra+
  '; adóptala con zana_mission_adopt para terminarla o pídele al usuario cancelarla con zana_mission_cancel$');
// Corrida de proyecto del cliente sobre un plan aprobado (como tests/fast-path-init.test.mjs).
async function projectRun(f,owner){
  // El doble de GitHub responde state=all desde su estado.
  const original=f.runtime.github.openPullsFor.bind(f.runtime.github);
  f.runtime.github.openPullsFor=(repo,branch,state='open')=>state==='all'
    ?Promise.resolve(f.api.state.pulls.filter(p=>p.head.ref===branch)):original(repo,branch,state);
  let w=await f.call('zana_workspace_create',{idea:'Crear un sistema de hitos extensible'},owner);
  w=await f.call('zana_workspace_update',{workspaceId:w.workspaceId,expectedVersion:0,
    answers:{goal:'Gestionar hitos',users:'Equipos',platform:'Web',features:'Planes',data:'Sin secretos'}},owner);
  w=await f.call('zana_workspace_update',{workspaceId:w.workspaceId,expectedVersion:1,plan:makePlan(w.brief)},owner);
  const approval=await f.call('zana_plan_approval_request',{workspaceId:w.workspaceId,expectedVersion:w.version},owner);
  f.runtime.planApproval.decide({approvalId:approval.approvalId,decision:'allow',passwordOk:true});
  const started=await f.call('zana_project_run_start',{workspaceId:w.workspaceId,...gh},owner);
  assert.equal(started.created,true,started.error);
  return started;
}
const hitoOf=projectId=>remoteRead(db=>loadRun(db,projectId).milestones[0]);
async function finalize(f,ticket,findings=[]){
  const reviewer=await f.session();
  assert.equal((await f.call('zana_review_claim',{ticket},reviewer)).state,'CLAIMED');
  await readDiff(f.call,ticket,reviewer);
  for(const lens of LENSES)assert.equal((await f.call('zana_review_lens_submit',
    {ticket,lens,findings:lens==='risk'?findings:[],evidence:['Diff completo revisado']},reviewer)).error,undefined);
  const done=await f.call('zana_review_finalize',{ticket,execution:'SEQUENTIAL_SAME_CONVERSATION'},reviewer);
  assert.equal(done.error,undefined,done.error);
  return {reviewer,event:done.event};
}
// Misión por la vía rápida con PR #7 verde y revisión finalizada (APPROVE o, con hallazgos, REQUEST_CHANGES).
async function reviewed(f,author,findings=[]){
  const m=await f.call('zana_mission_init',fast,author);
  assert.equal(m.error,undefined,m.error);
  f.api.state.push('zana/'+m.id,sha('a'));f.api.state.green(sha('a'));f.api.state.openPull('zana/'+m.id,7);
  const t=await f.call('zana_review_request',{missionId:m.id},author);
  assert.match(t.ticket??'',/^ZR-/,JSON.stringify(t));
  return {m,...await finalize(f,t.ticket,findings)};
}
const blocker=[{severity:'BLOCKER',location:'src/a.mjs:1',evidence:'falla',origin:'INTRODUCED'}];

test('CRITICAL: una misión de hito ociosa con PR abierto no se estaciona al iniciar el mismo hito',async()=>{
  const f=await remoteFixture({envExtra:{ZANA_GITHUB_REPOS:'o/*'}});
  try{
    const owner=await f.session();
    const started=await projectRun(f,owner);
    const milestone={id:'core',final:true};
    const first=await f.call('zana_mission_init',{...fast,milestone},owner);
    assert.equal(first.error,undefined,first.error);
    assert.equal(isErr(await write(f,first,owner)),false);
    f.api.state.push(first.github.branch,sha('a'));f.api.state.green(sha('a'));f.api.state.openPull(first.github.branch,7);
    await age(first.id);
    // Sin el arreglo: la misión se cancelaba y archivaba, y después el init fallaba con PRIOR_PR_OPEN.
    const second=await f.call('zana_mission_init',{...fast,milestone},owner);
    assert.match(second.error,busy(first.id,', PR #7 abierto'));
    const state=await readState();
    assert.deepEqual([state.id,state.status||'ACTIVE'],[first.id,'ACTIVE'],'la misión sigue en el slot y activa');
    assert.deepEqual(await slotAudit(),[],'nada se estacionó');
    const hito=await hitoOf(started.projectId);
    assert.deepEqual([hito.running?.missionId,hito.attempts.length],[first.id,0],'el hito sigue tomado y no gastó intento');
    assert.equal((await f.call('zana_mission_history',{},owner)).items.length,0);
    // Sigue adoptable desde otra conversación del mismo cliente (el lease de una misión ociosa ya venció).
    await transact(mission=>{mission.units[0].run.expiresAt=new Date(Date.now()-1000).toISOString();mission.revision++;return mission;});
    const other=await f.session();
    const adopted=await f.call('zana_mission_adopt',{missionId:first.id},other);
    assert.equal(adopted.adopted,true,adopted.error);
  }finally{await f.cleanup();}
});

test('estacionar: ociosa sin PR sí; otro cliente OAuth, GitHub caído, APPROVE sin fusionar o ticket vigente no',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),b=await f.session(),other=await f.session('zana-chatgpt','zc_otro');
    const first=await f.call('zana_mission_init',fast,a);
    await age(first.id);
    // Otro cliente OAuth no estaciona una misión ajena, aunque no tenga corrida.
    assert.match((await f.call('zana_mission_init',fast,other)).error,busy(first.id));
    assert.equal((await readState()).id,first.id);
    assert.equal(isErr(await write(f,first,a)),false,'la autora sigue escribiendo');
    await age(first.id);
    // La consulta de PR a GitHub falla: no se estaciona.
    const openPullsFor=f.runtime.github.openPullsFor;
    f.runtime.github.openPullsFor=async()=>{throw new GitHubApiError(502,'Bad Gateway');};
    assert.match((await f.call('zana_mission_init',fast,b)).error,busy(first.id));
    f.runtime.github.openPullsFor=openPullsFor;
    assert.deepEqual([(await readState()).id,await slotAudit()],[first.id,[]]);
    // Un PR abierto de otra rama no cuenta; sin PR de su rama, la misma cuenta la estaciona.
    f.api.state.push('zana/otra',sha('c'));f.api.state.openPull('zana/otra',3);
    const second=await f.call('zana_mission_init',fast,b);
    assert.equal(second.error,undefined,second.error);
    assert.deepEqual(second.parked,{missionId:first.id,repo:'o/r',branch:'zana/'+first.id});
    assert.deepEqual(await slotAudit(),[[first.id,'AUTO_PARKED_IDLE']]);
    f.api.state.pulls.length=0;
    // Ticket vigente: la respuesta dice en qué va la revisión.
    f.api.state.push('zana/'+second.id,sha('a'));f.api.state.green(sha('a'));f.api.state.openPull('zana/'+second.id,7);
    const t=await f.call('zana_review_request',{missionId:second.id},b);
    assert.match(t.ticket??'',/^ZR-/,JSON.stringify(t));
    await age(second.id);
    assert.match((await f.call('zana_mission_init',fast,a)).error,busy(second.id,', revisión OPEN'));
    // APPROVE sin fusionar: trabajo entregado, no se estaciona ni con el PR cerrado.
    assert.equal((await finalize(f,t.ticket)).event,'APPROVE');
    f.api.state.pulls[0].state='closed';
    await age(second.id);
    assert.match((await f.call('zana_mission_init',fast,a)).error,busy(second.id,', revisión APPROVE sin fusionar'));
    assert.equal((await readState()).id,second.id);
  }finally{await f.cleanup();}
});

test('init valida la corrida antes de estacionar y, si falla después, el error dice qué misión estacionó',async()=>{
  const f=await remoteFixture({envExtra:{ZANA_GITHUB_REPOS:'o/*'}});
  try{
    const owner=await f.session();
    const started=await projectRun(f,owner);
    const milestone={id:'core',final:true};
    const first=await f.call('zana_mission_init',{...fast,milestone},owner);
    assert.equal(first.error,undefined,first.error);
    await age(first.id);
    // Validaciones que no dependen del slot: fallan sin tocar la misión ociosa.
    assert.match((await f.call('zana_mission_init',fast,owner)).error,/^RUN_MILESTONE_REQUIRED: /);
    assert.match((await f.call('zana_mission_init',{...fast,milestone:{id:'no-existe',final:true}},owner)).error,/^MILESTONE_NOT_READY: /);
    assert.deepEqual([(await readState()).id,await slotAudit(),(await hitoOf(started.projectId)).attempts.length],[first.id,[],0]);
    // Falla después de estacionar (GitHub se cae al releer la base): el error termina avisando.
    const branchHead=f.runtime.github.branchHead.bind(f.runtime.github);
    let reads=0;
    f.runtime.github.branchHead=async(...args)=>{if(++reads>1)throw new GitHubApiError(502,'Bad Gateway');return branchHead(...args);};
    const failed=await f.call('zana_mission_init',{...fast,milestone},owner);
    f.runtime.github.branchHead=branchHead;
    assert.equal(failed.error,'GITHUB_UNAVAILABLE: no se pudo leer HEAD de la base (se estacionó la misión '+first.id+' de o/r)');
    assert.equal(await readState(),null);
    assert.deepEqual(await slotAudit(),[[first.id,'AUTO_PARKED_IDLE']]);
    // outsidePlan también se ensaya antes de estacionar y, válido, estaciona.
    const second=await f.call('zana_mission_init',{...fast,milestone},owner);
    assert.equal(second.error,undefined,second.error);
    assert.equal(second.parked,undefined);
    await age(second.id);
    const third=await f.call('zana_mission_init',{...fast,outsidePlan:'Arreglo urgente fuera del plan aprobado'},owner);
    assert.equal(third.error,undefined,third.error);
    assert.equal(third.parked.missionId,second.id);
    assert.equal(third.run.outsidePlan,true);
    // Una ociosa que no tiene el hito tomado también se estaciona al iniciar ese hito.
    await age(third.id);
    const fourth=await f.call('zana_mission_init',{...fast,milestone},owner);
    assert.deepEqual([fourth.parked?.missionId,fourth.run?.milestoneId],[third.id,'core'],fourth.error);
  }finally{await f.cleanup();}
});

test('zana_correction_start: otro cliente OAuth no recibe la unidad de corrección de una misión ajena',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),other=await f.session('zana-chatgpt','zc_otro'),same=await f.session();
    const {m}=await reviewed(f,a,blocker);
    const foreign=await f.call('zana_correction_start',{missionId:m.id},other);
    assert.equal(foreign.error,undefined,foreign.error);
    assert.equal(foreign.unit,undefined);
    assert.match(foreign.autostart.reason,new RegExp('^SESSION_NOT_AUTHOR: la unidad '+foreign.unitId+' quedó PENDING y no se arrancó nada; '));
    assert.match(foreign.next,/quedó PENDING: esta sesión no es la autora de la misión.*zana_mission_adopt/);
    const pending=await unit(foreign.unitId);
    assert.deepEqual([pending.status,pending.attempts,pending.run],['PENDING',0,null]);
    assert.match(errText(await write(f,m,other)),/NO_RUNNING_UNIT/);
    // Otra conversación del mismo cliente la arranca por el flujo viejo y escribe.
    const batch=await f.call('zana_start_batch',{},same);
    assert.equal(batch.packets?.[0]?.unitId,foreign.unitId,batch.error);
    assert.equal(isErr(await write(f,m,same)),false);
  }finally{await f.cleanup();}
  const g=await remoteFixture();
  try{
    // explicit con el mismo cliente OAuth: la unidad de corrección queda RUNNING para quien llama.
    const a=await g.session(),same=await g.session();
    const {m}=await reviewed(g,a,blocker);
    const corr=await g.call('zana_correction_start',{missionId:m.id},same);
    assert.deepEqual([corr.unit?.id,corr.unit?.status,corr.autostart],[corr.unitId,'RUNNING',undefined],corr.error);
    assert.equal((await unit(corr.unitId)).run.sessionId,same.sessionId);
  }finally{await g.cleanup();}
});

test('zana_mission_close tras el autocierre: solo la autora reemplaza el resumen sintético',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),other=await f.session('zana-chatgpt','zc_otro');
    const {m,reviewer}=await reviewed(f,a);
    const merged=await f.call('zana_merge',{missionId:m.id},a);
    assert.deepEqual([merged.state,merged.closed,merged.archived],['MERGED',true,true],merged.error);
    const synthetic=await summaryBody(m.id);
    const planted={done:'Resumen plantado por otro cliente OAuth sobre una misión ajena',
      decisions:[{topic:'plantado',body:'decisión plantada por otro cliente'}],conventions:[],pending:[],keyFiles:[]};
    assert.match((await f.call('zana_mission_close',{summary:planted},other)).error,/^NOT_AUTHOR: la misión [0-9a-f-]{36} ya se cerró sola/);
    assert.match((await f.call('zana_mission_close',{summary:planted},reviewer)).error,/^REVIEWER_READ_ONLY: /);
    assert.equal(await summaryBody(m.id),synthetic,'el resumen no cambió');
    assert.equal(await remoteRead(db=>db.prepare("SELECT COUNT(*) n FROM project_memory WHERE topic='plantado'").get().n),0);
    // La autora sí lo reemplaza.
    const own={...planted,done:'Resumen real de la autora con lo que se hizo en la misión',decisions:[]};
    const closed=await f.call('zana_mission_close',{summary:own},a);
    assert.deepEqual([closed.already,closed.archived,closed.error],[true,true,undefined]);
    assert.match(await summaryBody(m.id),/Resumen real de la autora/);
  }finally{await f.cleanup();}
});

test('zana_review_request: si el head se mueve antes de emitir responde HEAD_MOVED sin completar ni emitir',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    const branch='zana/'+m.id;
    f.api.state.push(branch,sha('a'));f.api.state.green(sha('a'));f.api.state.openPull(branch,7);
    const g=f.runtime.github,pullFiles=g.pullFiles.bind(g),pull=g.pull.bind(g);
    // El head cambia justo después de la relectura que acompaña a la medición del PR.
    let armed=false,moved=false;
    g.pullFiles=async(...x)=>{const r=await pullFiles(...x);armed=true;return r;};
    g.pull=async(...x)=>{const r=await pull(...x);if(armed&&!moved){moved=true;f.api.state.push(branch,sha('b'));}return r;};
    const raced=await f.call('zana_review_request',{missionId:m.id},a);
    g.pullFiles=pullFiles;g.pull=pull;
    assert.equal(moved,true);
    assert.equal(raced.error,'HEAD_MOVED: el head pasó de aaaaaaa a bbbbbbb; vuelve a llamar zana_review_request');
    assert.equal(await tickets(),0);
    const state=await readState();
    assert.deepEqual([state.units[0].status,state.reviewCount||0],['RUNNING',0],'ni unidad completada ni ronda gastada');
    // Con el head nuevo en verde, la siguiente llamada emite sobre ese SHA.
    f.api.state.green(sha('b'));
    const t=await f.call('zana_review_request',{missionId:m.id},a);
    assert.deepEqual([/^ZR-/.test(t.ticket??''),t.sha,t.completedUnits],[true,sha('b'),['code']],JSON.stringify(t));
  }finally{await f.cleanup();}
});

test('CHECKS_PENDING propaga fallback, nota y conteo; sin ningún check tras 10 minutos responde CHECKS_STALLED',async()=>{
  let offset=0;
  const f=await remoteFixture({runtimeOptions:{reviewPoll:{sleep:async()=>{},now:()=>Date.now()+offset}}});
  try{
    const a=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    f.api.state.push('zana/'+m.id,sha('a'));f.api.state.openPull('zana/'+m.id,7);
    // El repo no tiene el workflow de checks: vale su propio CI (fallback REPO_CI) y la respuesta lo dice.
    const g=f.runtime.github;
    g.dispatchWorkflow=async()=>{throw new GitHubApiError(404,'Not Found');};
    g.workflowCount=async()=>2;
    const first=await f.call('zana_review_request',{missionId:m.id},a);
    assert.deepEqual([first.state,first.fallback,first.runs,first.missing],['CHECKS_PENDING','REPO_CI',0,undefined],JSON.stringify(first));
    assert.match(first.note,/No se pudo disparar .*CI propio del repo/);
    // La segunda llamada no vuelve a iniciar checks y conserva el aviso.
    const second=await f.call('zana_review_request',{missionId:m.id},a);
    assert.deepEqual([second.state,second.checkId,second.fallback,second.note],['CHECKS_PENDING',first.checkId,'REPO_CI',first.note]);
    // Pasados 10 minutos sin ningún check run ni corrida en curso: estado terminal, sin error ni ronda.
    offset=11*60_000;
    const stalled=await f.call('zana_review_request',{missionId:m.id},a);
    assert.deepEqual(stalled,{ticket:null,state:'CHECKS_STALLED',checkId:first.checkId,sha:sha('a'),missing:[],
      hint:'ningún check corrió sobre este SHA: el repo necesita un workflow que corra en pull_request o en zana/**; avisa al usuario, no sigas reintentando'});
    assert.equal(await tickets(),0);
    const state=await readState();
    assert.deepEqual([state.units[0].status,state.reviewCount||0],['RUNNING',0]);
    // Una corrida de Actions en curso, o no poder consultarla, no es estar sin salida.
    f.api.state.workflowRuns[sha('a')]=[{id:1,head_sha:sha('a'),status:'in_progress',path:'.github/workflows/ci.yml'}];
    assert.equal((await f.call('zana_review_request',{missionId:m.id},a)).state,'CHECKS_PENDING');
    f.api.state.workflowRuns={};
    const workflowRuns=g.workflowRuns;
    g.workflowRuns=async()=>{throw new GitHubApiError(502,'Bad Gateway');};
    assert.equal((await f.call('zana_review_request',{missionId:m.id},a)).state,'CHECKS_PENDING');
    g.workflowRuns=workflowRuns;
    // Un check run en curso tampoco; cuando termina verde sale el ticket.
    f.api.state.checkRuns[sha('a')]=[{id:9,name:'test',status:'in_progress',conclusion:null,head_sha:sha('a')}];
    const running=await f.call('zana_review_request',{missionId:m.id},a);
    assert.deepEqual([running.state,running.runs],['CHECKS_PENDING',1]);
    f.api.state.checkRuns={};f.api.state.green(sha('a'));
    assert.match((await f.call('zana_review_request',{missionId:m.id},a)).ticket??'',/^ZR-/);
  }finally{await f.cleanup();}
});

test('CHECKS_STALLED con check requerido ausente: lo nombra en missing y en el hint',async()=>{
  let offset=0;
  const f=await remoteFixture({envExtra:{ZANA_REQUIRED_CHECKS:'test,lint'},
    runtimeOptions:{reviewPoll:{sleep:async()=>{},now:()=>Date.now()+offset}}});
  try{
    const a=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    f.api.state.push('zana/'+m.id,sha('a'));f.api.state.green(sha('a'));f.api.state.openPull('zana/'+m.id,7);
    const pending=await f.call('zana_review_request',{missionId:m.id},a);
    assert.deepEqual([pending.state,pending.missing,pending.runs],['CHECKS_PENDING',['lint'],1],JSON.stringify(pending));
    offset=11*60_000;
    const stalled=await f.call('zana_review_request',{missionId:m.id},a);
    assert.deepEqual([stalled.state,stalled.missing,stalled.ticket],['CHECKS_STALLED',['lint'],null]);
    assert.match(stalled.hint,/, o falta el check requerido lint; avisa al usuario, no sigas reintentando$/);
    assert.equal((await readState()).reviewCount||0,0);
    // Aparece el requerido: la misma misión sigue y obtiene su ticket.
    f.api.state.green(sha('a'),'lint');
    assert.match((await f.call('zana_review_request',{missionId:m.id},a)).ticket??'',/^ZR-/);
  }finally{await f.cleanup();}
});

test('zana_merge sobre una misión cancelada o estacionada: MERGED real, closed:false y sin resumen',async()=>{
  const f=await remoteFixture();
  try{
    // Cancelada y todavía en el slot.
    const a=await f.session();
    const {m}=await reviewed(f,a);
    assert.equal((await f.call('zana_mission_cancel',{},a)).status,'CANCELLED');
    const merged=await f.call('zana_merge',{missionId:m.id,summary:'Resumen de la autora que no se puede guardar ya'},a);
    assert.deepEqual([merged.state,merged.merged,merged.closed,merged.archived,merged.autoClose?.ok],['MERGED',true,false,false,false],merged.error);
    assert.match(merged.autoClose.reason,/^MISSION_CANCELLED: la misión [0-9a-f-]{36} estaba cancelada o estacionada/);
    assert.equal(f.api.state.merges.length,1);
    assert.equal(await summaryBody(m.id),undefined,'no se guardó resumen');
    // Ya archivada (otra misión ocupa el slot): el reintento dice lo mismo, con archived:true.
    const next=await f.call('zana_mission_init',fast,a);
    assert.equal(next.error,undefined,next.error);
    const again=await f.call('zana_merge',{missionId:m.id},a);
    assert.deepEqual([again.state,again.already,again.closed,again.archived,again.autoClose?.ok],['MERGED',true,false,true,false],again.error);
    assert.match(again.autoClose.reason,/^MISSION_CANCELLED: /);
    assert.equal(f.api.state.merges.length,1);
    assert.equal((await readState()).id,next.id);
  }finally{await f.cleanup();}
});

test('skill zana-odd: autorización del merge, largo de summary, CHECKS_STALLED y MISSION_ACTIVE',()=>{
  const odd=readFileSync(new URL('../skills/zana-odd/SKILL.md',import.meta.url),'utf8');
  assert.match(odd,/`APPROVE`: `zana_merge` con `summary` \([^\n]*un texto de 20 a 1000 caracteres\), solo si la regla de autorización de §2 lo permite[^\n]*`outsidePlan`[^\n]*usuario lo pida/);
  assert.match(odd,/Autorización del merge: `zana_merge` sin preguntar solo para misiones de hitos de una corrida iniciada por el usuario sobre un plan APROBADO/);
  assert.match(odd,/`CHECKS_STALLED`: ningún check corrió sobre el SHA; para y avisa al usuario/);
  assert.match(odd,/\| `CHECKS_STALLED` \|[^\n]*avisa al usuario y no reintentes/);
  assert.match(odd,/\| `MISSION_ACTIVE` \|[^\n]*`zana_mission_adopt` para terminarla; antes de `zana_mission_cancel`, pregunta al usuario/);
  assert.ok(Buffer.byteLength(odd)<=5000,'zana-odd cabe en 5000 bytes: '+Buffer.byteLength(odd));
});

// ── Hallazgos de la revisión automática de Codex sobre el PR ──
const expireUnit=(id='code',ms=-1000)=>transact(m=>{m.units.find(u=>u.id===id).run.expiresAt=new Date(Date.now()+ms).toISOString();m.revision++;return m;});

test('traspaso de unidad: el paquete de la sesión anterior deja de valer al adoptar (token y generación rotan)',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),b=await f.session();
    const m=await f.call('zana_mission_init',{spec:f.spec,github:gh},a);
    const packet=(await f.call('zana_start_batch',{leaseSeconds:30},a)).packets[0];
    assert.equal(packet.unitId,'code');
    await expireUnit();
    const adopted=await f.call('zana_mission_adopt',{missionId:m.id},b);
    assert.equal(adopted.adopted,true,adopted.error);
    let u=await unit('code');
    assert.equal(u.run.sessionId,b.sessionId);
    assert.notEqual(u.run.token,packet.token);
    assert.equal(u.run.leaseGeneration,packet.leaseGeneration+1);
    // La sesión vieja llega tarde con su paquete: ni renueva ni completa la unidad de la nueva dueña.
    const beat=await f.call('zana_unit_heartbeat',{unitId:'code',token:packet.token,leaseGeneration:packet.leaseGeneration,leaseSeconds:60},a);
    assert.match(beat.error,/Invalid or stale/);
    f.api.state.push('zana/'+m.id,sha('a'));f.api.state.green(sha('a'));
    const late=await f.call('zana_complete_unit',{unitId:'code',token:packet.token,leaseGeneration:packet.leaseGeneration,
      outcome:{success:false,summary:'llegó tarde',evidence:['e']}},a);
    assert.match(late.error,/Invalid or stale run token/);
    u=await unit('code');
    assert.deepEqual([u.status,u.run.sessionId],['RUNNING',b.sessionId]);
    // La nueva dueña recupera el paquete vigente y completa.
    const fresh=(await f.call('zana_start_batch',{},b)).packets[0];
    assert.equal(fresh.token,u.run.token);
    const done=await f.call('zana_complete_unit',{unitId:'code',token:fresh.token,leaseGeneration:fresh.leaseGeneration,
      outcome:{success:true,summary:'código listo',evidence:['checks verdes']}},b);
    assert.equal(done.error,undefined,done.error);
  }finally{await f.cleanup();}
});

test('estacionar: si la misión ociosa se retoma mientras se consulta GitHub, no se cancela',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),b=await f.session();
    const old=await f.call('zana_mission_init',fast,a);
    await age(old.id);
    // La autora retoma (su actividad mueve la última actividad) justo durante la consulta de PR abiertos.
    const openPullsFor=f.runtime.github.openPullsFor.bind(f.runtime.github);
    let resumed=0;
    f.runtime.github.openPullsFor=async(...args)=>{
      const pulls=await openPullsFor(...args);
      resumed++;
      await remoteWrite(db=>db.prepare('UPDATE active_mission SET updated_at=? WHERE id=?').run(new Date().toISOString(),old.id));
      return pulls;
    };
    const second=await f.call('zana_mission_init',{spec:{objective:'Otra misión mientras la primera se retoma'},github:gh},b);
    assert.ok(resumed>=1);
    assert.match(second.error,busy(old.id));
    const state=await readState();
    assert.deepEqual([state.id,state.status||'ACTIVE'],[old.id,'ACTIVE']);
    assert.deepEqual((await slotAudit()).filter(([,outcome])=>outcome==='AUTO_PARKED_IDLE'),[]);
    // Sin la reanudación, la misma misión ociosa sí se estaciona.
    f.runtime.github.openPullsFor=openPullsFor;
    await age(old.id);
    const third=await f.call('zana_mission_init',{spec:{objective:'Otra misión con la primera realmente ociosa'},github:gh},b);
    assert.equal(third.error,undefined,third.error);
    assert.equal(third.parked.missionId,old.id);
  }finally{await f.cleanup();}
});
