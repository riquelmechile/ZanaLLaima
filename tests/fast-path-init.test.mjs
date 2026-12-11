// Vía rápida 0.11 (WS-A1): zana_mission_init arranca sola la unidad de código, el servidor maneja el
// lease de la sesión autora, el slot ocupado se libera solo y el flujo viejo sigue funcionando igual.
import test from 'node:test';
import assert from 'node:assert/strict';
import {remoteFixture,readDiff,sha} from './helpers/remote-fixture.mjs';
import {makePlan} from './helpers/plan-fixture.mjs';
import {remoteRead,remoteWrite,transact,readState} from '../src/store.mjs';
import {loadRun} from '../src/project-run-store.mjs';
import {writeAudit} from '../src/remote-state.mjs';
import {remoteConfig} from '../src/remote-config.mjs';
import {RANGES} from '../src/budget.mjs';
import {createMission} from '../src/core.mjs';

const gh={repo:'o/r',base:'main'};
const fast={spec:{objective:'Agregar una función pequeña con su test'},github:gh};
const ds=(f,operation,args,s,missionId)=>f.call('zana_ds_github',{operation,arguments:args,...(missionId?{missionId}:{})},s);
const errText=r=>r.raw?.content?.[0]?.text??r.content?.[0]?.text??'';
const isErr=r=>Boolean(r.error||r.isError);
const write=(f,m,s)=>ds(f,'create_or_update_file',{owner:'o',repo:'r',branch:m.github.branch,path:'src/a.mjs',content:'x',message:'m'},s,m.id);
const unitOf=async(id='code')=>(await readState()).units.find(u=>u.id===id);
// Mueve el vencimiento del lease de una unidad RUNNING (negativo: ya venció).
const expire=(id='code',ms=-1000)=>transact(m=>{m.units.find(u=>u.id===id).run.expiresAt=new Date(Date.now()+ms).toISOString();m.revision++;return m;});
const changes=()=>remoteRead(db=>db.prepare("SELECT COUNT(*) n FROM state_events WHERE category='STATE_CHANGED'").get().n);
// Deja a la misión sin actividad desde hace `hours` horas.
const age=(id,hours=7)=>remoteWrite(db=>{
  const old=new Date(Date.now()-hours*3_600_000).toISOString();
  db.prepare('UPDATE active_mission SET updated_at=? WHERE id=?').run(old,id);
  db.prepare('UPDATE remote_activity SET created_at=? WHERE mission_id=?').run(old,id);
  db.prepare('UPDATE review_tickets SET updated_at=? WHERE mission_id=?').run(old,id);
  db.prepare('UPDATE remote_audit SET at=? WHERE mission_id=?').run(old,id);
});
const slotAudit=()=>remoteRead(db=>db.prepare("SELECT mission_id,outcome FROM remote_audit WHERE tool='zana_mission_init.slot' ORDER BY seq").all()
  .map(r=>[r.mission_id,r.outcome]));
const noUnit=hint=>new RegExp('NO_RUNNING_UNIT: this session holds no RUNNING unit of mission [0-9a-f-]{36}; .*'+hint);
const clean=lens=>({lens,findings:[],evidence:['read every page']});
const blocker={lens:'risk',findings:[{severity:'BLOCKER',location:'src/a.mjs:1',evidence:'falla',origin:'INTRODUCED'}],evidence:['diff']};
// Ticket de revisión del head actual y una revisión que pide cambios.
async function requestChanges(f,missionId,author){
  const t=await f.call('zana_review_request',{missionId},author);
  assert.ok(t.ticket,JSON.stringify(t));
  const reviewer=await f.session();
  assert.equal((await f.call('zana_review_claim',{ticket:t.ticket},reviewer)).error,undefined);
  await readDiff(f.call,t.ticket,reviewer);
  for(const l of [blocker,clean('readability'),clean('reliability'),clean('resilience')])
    assert.equal((await f.call('zana_review_lens_submit',{ticket:t.ticket,...l},reviewer)).error,undefined);
  assert.equal((await f.call('zana_review_finalize',{ticket:t.ticket,execution:'PARALLEL_SUBAGENTS'},reviewer)).event,'REQUEST_CHANGES');
  return reviewer;
}

test('init mínimo: crea la unidad de código, la arranca para la sesión y deja escribir sin start_batch',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    assert.equal(m.error,undefined,m.error);
    assert.deepEqual(m.codeUnits,['code']);
    assert.deepEqual(m.units.map(u=>[u.id,u.effect,u.status,u.attempts]),[['code','READ','RUNNING',1]]);
    assert.deepEqual(Object.keys(m.unit).sort(),['expiresAt','id','status']);
    assert.deepEqual([m.unit.id,m.unit.status],['code','RUNNING']);
    const left=Date.parse(m.unit.expiresAt)-Date.now();
    assert.ok(left>3_500_000&&left<=3_600_000,String(left));
    assert.ok(m.next.length<=400&&/zana_ds_github/.test(m.next)&&/zana_review_request/.test(m.next),m.next);
    assert.equal(m.autostart,undefined);
    assert.equal(m.parked,undefined);
    // Presupuesto de la vía rápida para las claves que el llamador no trae.
    assert.deepEqual([m.budget.limits.maxLeaseSeconds,m.budget.limits.maxMissionSeconds,m.budget.limits.maxReviewRounds],
      [3600,604800,Math.min(8,RANGES.maxReviewRounds[1])]);
    const unit=await unitOf();
    assert.equal(unit.instruction,fast.spec.objective);
    assert.equal(unit.run.sessionId,a.sessionId);
    assert.equal(JSON.stringify(m).includes(unit.run.token),false,'el token no sale en init');
    // Escribe sin zana_start_batch; con más de la mitad del lease no se abre otra transacción.
    const before=await changes();
    assert.equal(isErr(await write(f,m,a)),false);
    assert.equal(await changes(),before);
    // El flujo viejo puede pedir el paquete de esa misma unidad: mismo intento y su token.
    assert.match((await f.call('zana_start_batch',{leaseSeconds:4000},a)).error,/Lease exceeds mission time budget/);
    const batch=await f.call('zana_start_batch',{leaseSeconds:120},a);
    assert.deepEqual([batch.packets.length,batch.packets[0].unitId,batch.packets[0].token,batch.packets[0].leaseGeneration],
      [1,'code',unit.run.token,1]);
    assert.ok(Date.parse(batch.packets[0].expiresAt)-Date.now()<=120_000);
    assert.equal((await unitOf()).attempts,1);
    assert.match((await f.call('zana_start_batch',{},a)).error,/No runnable batch/);
    const beat=await f.call('zana_unit_heartbeat',{unitId:'code',token:unit.run.token,leaseGeneration:1,leaseSeconds:60},a);
    assert.equal(beat.error,undefined,beat.error);
  }finally{await f.cleanup();}
});

test('init: el presupuesto explícito se respeta, effect por defecto READ y los errores traen un ejemplo',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session();
    const example=/ Ejemplo mínimo: \{"spec":\{"objective":"\.\.\."\},"github":\{"repo":"owner\/repo","base":"main"\}\}$/;
    for(const [args,code] of [
      [{spec:fast.spec,github:{repo:'x/y',base:'main'}},/^REPO_NOT_ALLOWED: /],
      [{spec:fast.spec,github:{repo:'o/r',base:'a..b'}},/^INVALID_BASE: /],
      [{spec:{objective:'Con escritura',units:[{id:'w',effect:'WRITE',paths:['a'],instruction:'x'}]},github:gh},/^Remote missions use READ units/],
      [{spec:{objective:'Units inválidas',units:'x'},github:gh},/^Provide between 1 and 100 work units/],
      [{spec:{objective:'Unidad rota',units:[null]},github:gh},/^Invalid work unit 0/],
      [{spec:{},github:gh},/^Objective must contain/],
      [{spec:null,github:gh},/^Objective must contain/],
      [{spec:{objective:'Presupuesto raro',budget:{nope:1}},github:gh},/unknown limit nope/],
      [{spec:{objective:'Presupuesto raro',budget:'x'},github:gh},/budget must be an object/],
      [{spec:{objective:'Presupuesto raro',budget:[1]},github:gh},/budget must be an object/],
    ]){
      const r=await f.call('zana_mission_init',args,a);
      assert.match(r.error??'',code,JSON.stringify(args));
      assert.match(r.error,example);
    }
    assert.equal(await readState(),null);
    const m=await f.call('zana_mission_init',{spec:{objective:'Con presupuesto propio',budget:{maxLeaseSeconds:60,maxReviewRounds:2},
      units:[{id:'impl',code:true,instruction:'Implementar'},{id:'notes',instruction:'Resumir',dependsOn:['impl']}]},github:gh},a);
    assert.equal(m.error,undefined,m.error);
    assert.deepEqual([m.budget.limits.maxLeaseSeconds,m.budget.limits.maxReviewRounds,m.budget.limits.maxMissionSeconds],[60,2,604800]);
    assert.deepEqual(m.units.map(u=>[u.id,u.effect,u.status]),[['impl','READ','PENDING'],['notes','READ','PENDING']]);
    // Con units explícitas init no arranca (el flujo viejo usa zana_start_batch) y lo dice.
    assert.equal(m.autostart.ok,false);
    assert.match(m.autostart.reason,/^DECLARED_UNITS: /);
    assert.equal(m.unit,undefined);
    // La primera escritura de la autora arranca la unidad de código con el lease máximo de la misión.
    assert.equal(isErr(await write(f,m,a)),false);
    const u=await unitOf('impl');
    assert.deepEqual([u.status,u.attempts,u.run.sessionId],['RUNNING',1,a.sessionId]);
    assert.ok(Date.parse(u.run.expiresAt)-Date.now()<=60_000);
  }finally{await f.cleanup();}
});

test('lease: vencido o por vencer se renueva solo al escribir y al completar, sin gastar intento',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    await expire();
    assert.equal(isErr(await write(f,m,a)),false);
    let u=await unitOf();
    assert.deepEqual([u.status,u.attempts,u.run.leaseGeneration],['RUNNING',1,1]);
    assert.ok(Date.parse(u.run.expiresAt)-Date.now()>3_500_000);
    // Menos de la mitad: se renueva. Más de la mitad: no se toca.
    await expire('code',60_000);
    assert.equal(isErr(await write(f,m,a)),false);
    const renewed=(await unitOf()).run.expiresAt;
    assert.ok(Date.parse(renewed)-Date.now()>3_500_000);
    assert.equal(isErr(await write(f,m,a)),false);
    assert.equal((await unitOf()).run.expiresAt,renewed);
    // zana_complete_unit del flujo viejo con el lease vencido: se renueva antes de completar.
    const packet=(await f.call('zana_start_batch',{},a)).packets[0];
    f.api.state.push(m.github.branch,sha('a'));f.api.state.green(sha('a'));
    await expire();
    const done=await f.call('zana_complete_unit',{unitId:'code',token:packet.token,leaseGeneration:packet.leaseGeneration,
      outcome:{success:true,summary:'código listo',evidence:['checks verdes']}},a);
    assert.equal(done.error,undefined,done.error);
    assert.deepEqual([done.units[0].status,done.units[0].attempts],['DONE',1]);
    // Sin unidad de código por hacer, el rechazo dice qué sigue.
    assert.match(errText(await write(f,m,a)),noUnit('la misión espera revisión: zana_merge si APPROVE o zana_correction_start si pidió cambios \\(sin ticket aún: zana_review_request\\)$'));
  }finally{await f.cleanup();}
});

test('lease: pasado el plazo de la misión no se renueva y el rechazo lo dice',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    await remoteWrite(db=>{
      const budget=JSON.parse(db.prepare('SELECT budget FROM active_mission').get().budget);
      budget.deadlineAt=new Date(Date.now()-1000).toISOString();
      db.prepare('UPDATE active_mission SET budget=?').run(JSON.stringify(budget));
    });
    await expire();
    assert.match(errText(await write(f,m,a)),noUnit('pasó su plazo'));
    assert.ok(Date.parse((await unitOf()).run.expiresAt)<Date.now());
    // Misión heredada sin presupuesto guardado: no tiene plazo y usa el lease por defecto del flujo viejo.
    await remoteWrite(db=>db.prepare('UPDATE active_mission SET budget=NULL').run());
    assert.equal(isErr(await write(f,m,a)),false);
    const left=Date.parse((await unitOf()).run.expiresAt)-Date.now();
    assert.ok(left>250_000&&left<=300_000,String(left));
    assert.equal((await f.call('zana_start_batch',{},a)).packets[0].unitId,'code');
  }finally{await f.cleanup();}
});

test('sesiones: solo la autora vigente maneja la unidad; la adopción la liga y la sesión vieja no revive su lease',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),b=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    // Otra sesión del mismo cliente, sin adoptar: ni arranca ni toma la unidad, vigente o vencida.
    assert.match(errText(await write(f,m,b)),noUnit('no es la autora vigente'));
    assert.match((await f.call('zana_mission_adopt',{missionId:m.id},b)).error,/ADOPT_MISSION_BUSY/);
    await expire();
    assert.match(errText(await write(f,m,b)),noUnit('no es la autora vigente'));
    // La adopción liga la unidad RUNNING a la sesión que adoptó, sin zana_session_rebind ni otro intento.
    const adopted=await f.call('zana_mission_adopt',{missionId:m.id},b);
    assert.deepEqual([adopted.adopted,adopted.unit.id,adopted.unit.status],[true,'code','RUNNING']);
    let u=await unitOf();
    // El traspaso rota token y generación: el paquete de la sesión anterior deja de valer.
    assert.deepEqual([u.attempts,u.run.leaseGeneration,u.run.sessionId,u.run.previousSessionId],[1,2,b.sessionId,a.sessionId]);
    assert.equal(isErr(await write(f,m,b)),false);
    assert.match(errText(await write(f,m,a)),noUnit('no es la autora vigente'));
    // Estado heredado: la unidad quedó a nombre de la sesión vieja y venció después de la adopción.
    await transact(s=>{const x=s.units[0];x.run.sessionId=a.sessionId;x.run.expiresAt=new Date(Date.now()-1000).toISOString();s.revision++;return s;});
    assert.match(errText(await write(f,m,a)),noUnit('no es la autora vigente'));
    u=await unitOf();
    assert.ok(u.run.sessionId===a.sessionId&&Date.parse(u.run.expiresAt)<Date.now(),'el lease viejo no revive');
    // La que adoptó la retoma.
    assert.equal(isErr(await write(f,m,b)),false);
    u=await unitOf();
    assert.deepEqual([u.attempts,u.run.sessionId],[1,b.sessionId]);
    // Un lease propio aún vigente de la sesión vieja sirve hasta que venza, pero no se renueva.
    await transact(s=>{const x=s.units[0];x.run.sessionId=a.sessionId;x.run.expiresAt=new Date(Date.now()+60_000).toISOString();s.revision++;return s;});
    assert.equal(isErr(await write(f,m,a)),false);
    assert.ok(Date.parse((await unitOf()).run.expiresAt)-Date.now()<=60_000);
  }finally{await f.cleanup();}
});

test('adopción: sin unidad RUNNING arranca la siguiente unidad de código para quien adopta',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),b=await f.session();
    const m=await f.call('zana_mission_init',{spec:f.spec,github:gh},a);
    // Sin adoptar, otra sesión tampoco arranca la unidad pendiente.
    assert.match(errText(await write(f,m,b)),noUnit('no es la autora vigente'));
    assert.equal((await unitOf()).attempts,0);
    const adopted=await f.call('zana_mission_adopt',{missionId:m.id},b);
    assert.deepEqual([adopted.adopted,adopted.alreadyAdopted,adopted.unit.id,adopted.unit.status],[true,false,'code','RUNNING']);
    const u=await unitOf();
    assert.deepEqual([u.attempts,u.run.sessionId],[1,b.sessionId]);
    assert.equal(isErr(await write(f,m,b)),false);
    assert.equal((await f.call('zana_mission_adopt',{missionId:m.id},b)).alreadyAdopted,true);
    // El flujo viejo recibe el token de esa unidad con zana_start_batch, sin otro intento.
    const packet=(await f.call('zana_start_batch',{},b)).packets[0];
    assert.deepEqual([packet.unitId,packet.token,packet.leaseGeneration],['code',u.run.token,1]);
  }finally{await f.cleanup();}
});

test('flujo viejo: units explícitas con next_batch, start_batch, heartbeat y complete siguen igual',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),c=await f.session(),d=await f.session('zana-chatgpt','zc_otro');
    const m=await f.call('zana_mission_init',{spec:f.spec,github:gh},a);
    assert.deepEqual(m.units.map(u=>[u.status,u.attempts]),[['PENDING',0],['PENDING',0]]);
    // zana_complete_unit no arranca unidades por su cuenta.
    assert.match((await f.call('zana_complete_unit',{unitId:'notes',token:'t'.repeat(10),outcome:{success:true,summary:'xxxxx',evidence:['e']}},a)).error,/Invalid or stale run token/);
    assert.equal((await unitOf()).attempts,0);
    const plan=await f.call('zana_next_batch',{},a);
    assert.deepEqual([plan.mode,plan.units.map(u=>u.id)],['SERIAL_PLAN',['code']]);
    const packet=(await f.call('zana_start_batch',{leaseSeconds:30},c)).packets[0];
    assert.equal(packet.unitId,'code');
    assert.ok(Date.parse(packet.expiresAt)-Date.now()<=30_000);
    const beat=await f.call('zana_unit_heartbeat',{unitId:'code',token:packet.token,leaseGeneration:packet.leaseGeneration,leaseSeconds:60},c);
    assert.equal(beat.error,undefined,beat.error);
    assert.equal(isErr(await write(f,m,c)),false);
    // La creadora no le quita la unidad a una sesión con lease vigente...
    assert.match(errText(await write(f,m,a)),noUnit('otra sesión tiene la unidad'));
    // ...ni a la sesión de otro cliente OAuth aunque su lease haya vencido.
    await transact(s=>{const x=s.units[0];x.run.sessionId=d.sessionId;x.run.expiresAt=new Date(Date.now()-1000).toISOString();s.revision++;return s;});
    assert.match(errText(await write(f,m,a)),noUnit('otra sesión tiene la unidad'));
    // Vencida y de su mismo cliente: la retoma sin gastar intento.
    await transact(s=>{s.units[0].run.sessionId=c.sessionId;s.revision++;return s;});
    assert.equal(isErr(await write(f,m,a)),false);
    const u=await unitOf();
    assert.deepEqual([u.attempts,u.run.leaseGeneration,u.run.sessionId,u.run.previousSessionId],[1,2,a.sessionId,c.sessionId]);
    // Una unidad vencida sin sesión registrada (estado heredado) también la retoma la creadora.
    await transact(s=>{const x=s.units[0];delete x.run.sessionId;x.run.expiresAt=new Date(Date.now()-1000).toISOString();s.revision++;return s;});
    assert.equal(isErr(await write(f,m,a)),false);
    assert.deepEqual([(await unitOf()).run.sessionId,(await unitOf()).run.previousSessionId],[a.sessionId,null]);
    // El traspaso rotó el token: el paquete viejo ya no sirve y el flujo viejo recupera el nuevo con zana_start_batch.
    const again=(await f.call('zana_start_batch',{},a)).packets[0];
    assert.notEqual(again.token,packet.token);
    assert.ok(again.leaseGeneration>packet.leaseGeneration);
    f.api.state.push(m.github.branch,sha('a'));f.api.state.green(sha('a'));
    const done=await f.call('zana_complete_unit',{unitId:'code',token:again.token,leaseGeneration:again.leaseGeneration,
      outcome:{success:true,summary:'código listo',evidence:['checks verdes']}},a);
    assert.equal(done.error,undefined,done.error);
    // 'notes' no es de código: el servidor no la arranca y zana_start_batch sigue haciéndolo.
    assert.match(errText(await write(f,m,a)),noUnit('la misión espera revisión'));
    assert.equal((await f.call('zana_start_batch',{},a)).packets[0].unitId,'notes');
  }finally{await f.cleanup();}
});

test('corrección: zana_correction_start deja la unidad fix RUNNING para la sesión que llama',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    assert.equal(isErr(await write(f,m,a)),false);
    f.api.state.push(m.github.branch,sha('a'));f.api.state.green(sha('a'));f.api.state.openPull(m.github.branch);
    const reviewer=await requestChanges(f,m.id,a);
    assert.match(errText(await write(f,m,a)),noUnit('la misión espera revisión'));
    const corr=await f.call('zana_correction_start',{missionId:m.id},a);
    assert.equal(corr.error,undefined,corr.error);
    assert.deepEqual([corr.unit.id,corr.unit.status],[corr.unitId,'RUNNING']);
    assert.match(corr.next,/is already RUNNING for this session → write on the mission branch .* → zana_review_request/);
    const u=await unitOf(corr.unitId);
    assert.deepEqual([u.status,u.attempts,u.run.sessionId],['RUNNING',1,a.sessionId]);
    assert.doesNotMatch(u.instruction,/zana_start_batch|zana_complete_unit/);
    assert.equal(isErr(await write(f,m,a)),false);
    // La sesión revisora nunca recibe unidad.
    assert.match(errText(await write(f,m,reviewer)),/REVIEWER_READ_ONLY/);
    // Aun sin dispatch (que la rechaza antes), el servidor no le arranca ni renueva nada a la revisora.
    const direct=await f.runtime.ops.zana_ds_github({operation:'create_or_update_file',missionId:m.id,
      arguments:{owner:'o',repo:'r',branch:m.github.branch,path:'src/a.mjs',content:'x',message:'m'}},reviewer).catch(error=>({error:String(error.message)}));
    assert.match(JSON.stringify(direct),/REVIEWER_READ_ONLY/);
    await assert.rejects(f.runtime.ops.zana_complete_unit({unitId:corr.unitId,token:'t'.repeat(10),
      outcome:{success:true,summary:'xxxxx',evidence:['e']}},reviewer),/REVIEWER_READ_ONLY/);
    assert.equal((await unitOf(corr.unitId)).run.sessionId,a.sessionId);
  }finally{await f.cleanup();}
});

test('corrección: con otra unidad en curso no se autoarranca y next sigue indicando zana_start_batch',async()=>{
  const f=await remoteFixture();
  try{
    const r=await f.authorReady();
    await requestChanges(f,r.missionId,r.author);
    assert.equal((await f.call('zana_start_batch',{},r.author)).packets[0].unitId,'notes');
    const corr=await f.call('zana_correction_start',{missionId:r.missionId},r.author);
    assert.equal(corr.error,undefined,corr.error);
    assert.equal(corr.unit,undefined);
    assert.match(corr.next,/^zana_start_batch → write on the mission branch/);
    // La escritura vale por la unidad en curso de la sesión; la de corrección sigue PENDING para zana_start_batch.
    assert.equal(isErr(await write(f,r.init,r.author)),false);
    assert.equal((await unitOf(corr.unitId)).status,'PENDING');
  }finally{await f.cleanup();}
});

test('slot ocupado: terminal o mergeada se archiva sola, activa y reciente responde MISSION_ACTIVE, inactiva se estaciona',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),b=await f.session();
    const first=await f.call('zana_mission_init',fast,a);
    // c) Activa y reciente: dice cuál es, dónde y qué hacer.
    const busy=await f.call('zana_mission_init',fast,b);
    assert.match(busy.error,new RegExp('^MISSION_ACTIVE: '+first.id+' en o/r, última actividad \\d{4}-\\d\\d-\\d\\dT[0-9:.]+Z; '+
      'adóptala con zana_mission_adopt para terminarla o pídele al usuario cancelarla con zana_mission_cancel$'));
    assert.equal((await readState()).id,first.id);
    // zana_mission_cancel con una misión esperada distinta no cancela nada.
    assert.match((await f.call('zana_mission_cancel',{expectedMissionId:'otra-mision'},a)).error,/^MISSION_CHANGED: /);
    // a) Terminal (CANCELLED sin archivar): se archiva sola.
    assert.equal((await f.call('zana_mission_cancel',{},a)).status,'CANCELLED');
    const second=await f.call('zana_mission_init',{spec:{...fast.spec,units:[]},github:gh},b);
    assert.equal(second.error,undefined,second.error);
    assert.equal(second.parked,undefined);
    assert.deepEqual(second.codeUnits,['code']);
    // a) Ya mergeada según la auditoría zana_merge.result MERGED: se cancela y archiva sin esperar.
    await remoteWrite(db=>writeAudit(db,{caller:b,tool:'zana_merge.result',missionId:second.id,outcome:'MERGED',category:'merge',detail:{headSha:sha('a')}}));
    const third=await f.call('zana_mission_init',fast,a);
    assert.equal(third.error,undefined,third.error);
    assert.equal(third.parked,undefined);
    // b) Sin actividad hace más de ZANA_MISSION_IDLE_PARK_HOURS (6): se estaciona y el init lo informa.
    await age(third.id);
    const fourth=await f.call('zana_mission_init',fast,b);
    assert.equal(fourth.error,undefined,fourth.error);
    assert.deepEqual(fourth.parked,{missionId:third.id,repo:'o/r',branch:third.github.branch});
    assert.deepEqual([fourth.unit.id,fourth.unit.status],['code','RUNNING']);
    assert.deepEqual(await slotAudit(),[[first.id,'TERMINAL'],[second.id,'ALREADY_MERGED'],[third.id,'AUTO_PARKED_IDLE']]);
    const history=await f.call('zana_mission_history',{},a);
    assert.deepEqual(history.items.map(x=>x.status),['CANCELLED','CANCELLED','CANCELLED']);
    assert.equal((await f.call('zana_mission_status',{},b)).id,fourth.id);
  }finally{await f.cleanup();}
});

test('slot ocupado: un ticket de revisión vigente o ZANA_MISSION_IDLE_PARK_HOURS=0 impiden estacionar',async()=>{
  const f=await remoteFixture();
  try{
    const a=await f.session(),b=await f.session();
    const m=await f.call('zana_mission_init',fast,a);
    f.api.state.push(m.github.branch,sha('a'));f.api.state.green(sha('a'));f.api.state.openPull(m.github.branch);
    assert.ok((await f.call('zana_review_request',{missionId:m.id},a)).ticket);
    await age(m.id);
    assert.match((await f.call('zana_mission_init',fast,b)).error,/^MISSION_ACTIVE: /);
    await remoteWrite(db=>db.prepare("UPDATE review_tickets SET state='EXPIRED' WHERE mission_id=?").run(m.id));
    // 0.11.1: con su PR todavía abierto tampoco se estaciona (trabajo entregado); cerrado sin merge, sí.
    assert.match((await f.call('zana_mission_init',fast,b)).error,/^MISSION_ACTIVE: .*, PR #7 abierto; /);
    f.api.state.pulls[0].state='closed';
    assert.equal((await f.call('zana_mission_init',fast,b)).parked.missionId,m.id);
  }finally{await f.cleanup();}
  const g=await remoteFixture({envExtra:{ZANA_MISSION_IDLE_PARK_HOURS:'0'}});
  try{
    const a=await g.session(),b=await g.session();
    const m=await g.call('zana_mission_init',fast,a);
    await age(m.id,800);
    assert.match((await g.call('zana_mission_init',fast,b)).error,/^MISSION_ACTIVE: /);
  }finally{await g.cleanup();}
  assert.equal(remoteConfig({}).missionIdleParkHours,6);
  assert.throws(()=>remoteConfig({ZANA_MISSION_IDLE_PARK_HOURS:'721'}),/ZANA_MISSION_IDLE_PARK_HOURS must be an integer 0-720/);
});

test('slot ocupado: estacionar la misión de un hito libera el hito; la corrida de otro cliente no se toca',async()=>{
  const f=await remoteFixture({envExtra:{ZANA_GITHUB_REPOS:'o/*'}});
  try{
    // El doble de GitHub no lista PR con state=all: se responde desde su estado.
    const original=f.runtime.github.openPullsFor.bind(f.runtime.github);
    f.runtime.github.openPullsFor=(repo,branch,state='open')=>state==='all'
      ?Promise.resolve(f.api.state.pulls.filter(p=>p.head.ref===branch)):original(repo,branch,state);
    const owner=await f.session();
    let w=await f.call('zana_workspace_create',{idea:'Crear un sistema de hitos extensible'},owner);
    w=await f.call('zana_workspace_update',{workspaceId:w.workspaceId,expectedVersion:0,
      answers:{goal:'Gestionar hitos',users:'Equipos',platform:'Web',features:'Planes',data:'Sin secretos'}},owner);
    w=await f.call('zana_workspace_update',{workspaceId:w.workspaceId,expectedVersion:1,plan:makePlan(w.brief)},owner);
    const approval=await f.call('zana_plan_approval_request',{workspaceId:w.workspaceId,expectedVersion:w.version},owner);
    f.runtime.planApproval.decide({approvalId:approval.approvalId,decision:'allow',passwordOk:true});
    const started=await f.call('zana_project_run_start',{workspaceId:w.workspaceId,...gh},owner);
    assert.equal(started.created,true,started.error);
    const milestone={id:'core',final:true};
    const first=await f.call('zana_mission_init',{...fast,milestone},owner);
    assert.equal(first.error,undefined,first.error);
    await age(first.id);
    // Otro cliente OAuth no estaciona la misión de una corrida ajena.
    const other=await f.session('zana-chatgpt','zc_otro');
    assert.match((await f.call('zana_mission_init',{spec:fast.spec,github:{repo:'o/otro',base:'main'}},other)).error,/^MISSION_ACTIVE: /);
    assert.equal((await readState()).id,first.id);
    // La dueña de la corrida sí: cancelar libera el hito y la misión nueva lo toma en el mismo init.
    const second=await f.call('zana_mission_init',{...fast,milestone},owner);
    assert.equal(second.error,undefined,second.error);
    assert.equal(second.parked.missionId,first.id);
    assert.deepEqual([second.unit.id,second.unit.status,second.run.milestoneId],['code','RUNNING','core']);
    const hito=await remoteRead(db=>loadRun(db,started.projectId).milestones[0]);
    assert.equal(hito.running.missionId,second.id);
    assert.ok(hito.attempts.some(x=>x.missionId===first.id&&/Misión cancelada/.test(x.reason)),JSON.stringify(hito.attempts));
  }finally{await f.cleanup();}
});

test('estado neutro: sin misión, zana_mission_status y zana_next_batch dicen cómo empezar',async()=>{
  const f=await remoteFixture();
  try{
    const s=await f.session();
    for(const tool of ['zana_mission_status','zana_next_batch'])
      assert.deepEqual(await f.call(tool,{},s),{mission:null,hint:'No hay misión activa: zana_mission_init crea una'});
    assert.match(errText(await ds(f,'create_or_update_file',{owner:'o',repo:'r',branch:'zana/x',path:'a',content:'x',message:'m'},s,
      '00000000-0000-0000-0000-000000000000')),/UNKNOWN_MISSION/);
    // Una misión sin unidades de código no tiene nada que el servidor pueda arrancar.
    const m=await f.call('zana_mission_init',{spec:{objective:'Solo análisis',units:[{id:'solo',instruction:'Leer y resumir'}]},github:gh},s);
    assert.deepEqual(m.codeUnits,[]);
    assert.match(errText(await write(f,m,s)),noUnit('no hay unidad de código lista'));
  }finally{await f.cleanup();}
});

test('slot ocupado: una misión local (no remota) activa no se estaciona aunque lleve días sin actividad',async()=>{
  const f=await remoteFixture();
  try{
    await transact(()=>createMission({objective:'local mission',units:[{id:'a',effect:'READ',instruction:'x'}]}));
    const local=await readState();
    await remoteWrite(db=>db.prepare('UPDATE active_mission SET updated_at=?').run(new Date(Date.now()-48*3_600_000).toISOString()));
    const r=await f.call('zana_mission_init',fast,await f.session());
    assert.match(r.error,new RegExp('^MISSION_ACTIVE: '+local.id+' en modo local, última actividad '));
    assert.equal((await readState()).id,local.id);
  }finally{await f.cleanup();}
});
