// "¿Qué hay pendiente?": la función pura sobre la base y su salida en zana_session_status.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {pendingWork,pendingHint,MAX_PENDING} from '../src/pending-work.mjs';
import {remoteFixture} from './helpers/remote-fixture.mjs';
import {remoteRead,remoteWrite} from '../src/store.mjs';

const DAY=86_400_000,NOW=Date.parse('2026-12-01T12:00:00Z'),iso=ms=>new Date(ms).toISOString();
const ME='zc_one',OTHER='zc_two',EVENTS=['zana.review.done','zana.project.milestone_done'];
function setup(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE review_tickets(ticket_id TEXT PRIMARY KEY,mission_id TEXT,repo TEXT,pr_number INTEGER,state TEXT,verdict TEXT,
      author_client TEXT,created_at TEXT,expires_at TEXT);
    CREATE TABLE remote_missions(mission_id TEXT PRIMARY KEY,repo TEXT,branch TEXT,code_units TEXT);
    CREATE TABLE remote_activity(seq INTEGER PRIMARY KEY AUTOINCREMENT,mission_id TEXT,client_id TEXT);`);
  const ticket=(id,{mission='m-one',pr=7,state='OPEN',verdict=null,client=ME,created=NOW-1000,expires=NOW+DAY}={})=>
    db.prepare('INSERT INTO review_tickets VALUES(?,?,?,?,?,?,?,?,?)').run(id,mission,'o/r',pr,state,verdict,client,iso(created),iso(expires));
  const remote=(id,codeUnits='["code"]')=>db.prepare('INSERT INTO remote_missions VALUES(?,?,?,?)').run(id,'o/r','zana/'+id,codeUnits);
  const activity=(id,client)=>db.prepare('INSERT INTO remote_activity(mission_id,client_id) VALUES(?,?)').run(id,client);
  const meta=(key,value)=>db.prepare('INSERT INTO metadata VALUES(?,?)').run(key,typeof value==='string'?value:JSON.stringify(value));
  const work=(extra={})=>pendingWork(db,{clientId:ME,now:NOW,...extra});
  return {db,ticket,remote,activity,meta,work};
}
const mission=(units=[{id:'code',status:'DONE'}],status)=>({id:'m-one',...(status?{status}:{}),units});
const sha=c=>c.repeat(40);
const part=(n,final=true)=>({missionId:'part-'+n,prNumber:n,headSha:sha('a'),mergeCommitSha:sha(String(n)),final,at:iso(NOW-DAY)});
const milestone=(id,over={})=>({id,dependsOn:[],objective:'objetivo',acceptance:'aceptación',status:'PENDING',parts:[],running:null,attempts:[],...over});
const run=(n,over={})=>({schema:'zana.project-run.v2',projectId:'zp_'+String(n).padStart(16,'0'),repo:'o/r'+n,base:'main',ownerClient:ME,
  workspaceId:'ws-'+n,planDigest:'c'.repeat(64),revision:1,status:'ACTIVE',
  milestones:[milestone('core'),milestone('api',{dependsOn:['core']}),milestone('docs')],outsidePlan:[],
  createdAt:iso(NOW-2*DAY),updatedAt:iso(NOW-DAY),...over});

test('REVIEW_READY: solo los tickets OPEN vigentes de este cliente, del más antiguo al más nuevo',()=>{
  const t=setup();
  try{
    assert.deepEqual(t.work(),[],'sin nada pendiente la lista queda vacía');
    assert.deepEqual(pendingWork(t.db),[],'sin cliente no hay nada que mostrar');
    t.ticket('t-nuevo',{pr:9,created:NOW-10});
    t.ticket('t-viejo',{pr:8,created:NOW-5000,mission:'m-otra'});
    t.ticket('t-ajeno',{client:OTHER});
    t.ticket('t-vencido',{expires:NOW});
    t.ticket('t-reclamado',{state:'CLAIMED'});
    const items=t.work();
    assert.deepEqual(items,[{kind:'REVIEW_READY',ticketId:'t-viejo',repo:'o/r',prNumber:8,missionId:'m-otra'},
      {kind:'REVIEW_READY',ticketId:'t-nuevo',repo:'o/r',prNumber:9,missionId:'m-one'}]);
    assert.match(pendingHint(items),/conversación revisora.*zana_review_claim\(\{ticket:"t-viejo"\}\)/);
  }finally{t.db.close();}
});

test('REVIEW_DONE y MISSION_ACTIVE: la misión del slot, si es de este cliente o no se puede saber',()=>{
  const t=setup();
  try{
    // Sin registro remoto ni actividad no se sabe de quién es: se muestra, sin repo ni rama.
    assert.deepEqual(t.work({mission:mission()}),[{kind:'MISSION_ACTIVE',missionId:'m-one',repo:null,branch:null,status:'ACTIVE'}]);
    t.remote('m-one','["code","fix"]');t.activity('m-one',ME);t.activity('m-one',null);
    const active={kind:'MISSION_ACTIVE',missionId:'m-one',repo:'o/r',branch:'zana/m-one',status:'ACTIVE'};
    assert.deepEqual(t.work({mission:mission()}),[active]);
    assert.match(pendingHint([active]),/zana_mission_status.*zana_mission_adopt/);
    // Último ticket FINALIZED y ninguna unidad de código corriendo ni por correr.
    t.ticket('t-1',{state:'FINALIZED',verdict:'REQUEST_CHANGES',created:NOW-9000});
    let items=t.work({mission:mission()});
    assert.deepEqual(items,[{kind:'REVIEW_DONE',missionId:'m-one',verdict:'REQUEST_CHANGES',prNumber:7},active]);
    assert.match(pendingHint(items),/zana_correction_start/);
    // La corrección ya empezó (unidad de código PENDING o RUNNING): la revisión ya no está pendiente.
    for(const status of ['PENDING','RUNNING'])
      assert.deepEqual(t.work({mission:mission([{id:'code',status:'DONE'},{id:'fix',status}])}),[active]);
    assert.deepEqual(t.work({mission:mission([{id:'code',status:'RUNNING'}])}),[active]);
    assert.deepEqual(t.work({mission:mission([{id:'code',status:'DONE'},{id:'notas',status:'PENDING'}])}).map(i=>i.kind),
      ['REVIEW_DONE','MISSION_ACTIVE'],'una unidad que no es de código no cuenta');
    // Un ticket más nuevo y aún abierto manda: REVIEW_READY, no REVIEW_DONE.
    t.ticket('t-2',{created:NOW-100});
    assert.deepEqual(t.work({mission:mission()}).map(i=>i.kind),['REVIEW_READY','MISSION_ACTIVE']);
    t.db.prepare("UPDATE review_tickets SET state='FINALIZED',verdict='APPROVE' WHERE ticket_id='t-2'").run();
    items=t.work({mission:mission()});
    assert.deepEqual(items[0],{kind:'REVIEW_DONE',missionId:'m-one',verdict:'APPROVE',prNumber:7});
    assert.match(pendingHint(items),/zana_merge\(\{missionId:"m-one"\}\)/);
    // Misión cerrada sin archivar: ocupa el slot, pero su revisión ya no está pendiente.
    items=t.work({mission:mission(undefined,'CLOSED')});
    assert.deepEqual(items,[{...active,status:'CLOSED'}]);
    assert.match(pendingHint(items),/CLOSED.*zana_mission_archive/);
  }finally{t.db.close();}
});

test('la misión de otro cliente no aparece; code_units ilegible no rompe',()=>{
  const t=setup();
  try{
    t.remote('m-one','no es json');t.activity('m-one',OTHER);
    t.ticket('t-1',{state:'FINALIZED',verdict:'APPROVE',client:OTHER});
    assert.deepEqual(t.work({mission:mission()}),[]);
    t.activity('m-one',ME);
    assert.deepEqual(t.work({mission:mission([{id:'code',status:'RUNNING'}])}).map(i=>i.kind),['REVIEW_DONE','MISSION_ACTIVE'],
      'sin lista de unidades de código basta el último ticket FINALIZED');
    t.db.prepare("UPDATE remote_missions SET code_units='{\"a\":1}'").run();
    assert.deepEqual(t.work({mission:mission([{id:'code',status:'RUNNING'}])}).map(i=>i.kind),['REVIEW_DONE','MISSION_ACTIVE']);
  }finally{t.db.close();}
});

test('MILESTONE_READY y READY_TO_DELIVER: por cada corrida de proyecto de este cliente',()=>{
  const t=setup();
  try{
    t.meta('zana:run:'+run(1).projectId,run(1));
    // Con un hito corriendo no hay hitos listos.
    t.meta('zana:run:'+run(2).projectId,run(2,{milestones:[milestone('core',{status:'RUNNING',
      running:{missionId:'m-run',final:true,baseSha:sha('b'),at:iso(NOW-DAY)}}),milestone('docs')]}));
    const done=n=>[milestone('core',{status:'DONE',parts:[part(n)]})];
    t.meta('zana:run:'+run(3).projectId,run(3,{status:'READY_TO_DELIVER',milestones:done(3)}));
    // Entregable hace más de 7 días: ya no se muestra.
    t.meta('zana:run:'+run(4).projectId,run(4,{status:'READY_TO_DELIVER',milestones:done(4),updatedAt:iso(NOW-7*DAY)}));
    t.meta('zana:run:'+run(5).projectId,run(5,{ownerClient:OTHER}));
    t.meta('zana:run:'+run(6).projectId,run(6,{status:'CANCELLED',reason:'Cancelada por el usuario'}));
    t.meta('zana:run:'+run(7).projectId,'{no es json');
    t.meta('zana:run:'+run(8).projectId,{schema:'otra cosa'});
    t.meta('zana:run-memory-dirty:'+run(1).projectId,iso(NOW));
    // Un hito PARTIAL también está listo para seguir.
    t.meta('zana:run:'+run(9).projectId,run(9,{milestones:[milestone('core',{status:'PARTIAL',parts:[part(9,false)]})]}));
    const items=t.work();
    assert.deepEqual(items,[{kind:'MILESTONE_READY',repo:'o/r1',milestoneId:'core'},{kind:'MILESTONE_READY',repo:'o/r1',milestoneId:'docs'},
      {kind:'READY_TO_DELIVER',repo:'o/r3'},{kind:'MILESTONE_READY',repo:'o/r9',milestoneId:'core'}]);
    assert.match(pendingHint(items),/zana_mission_init con milestone \{id:"core"\} en o\/r1/);
    assert.match(pendingHint(items.slice(2)),/zana_project_delivery_status\(\{repo:"o\/r3"\}\)/);
    assert.deepEqual(pendingWork(t.db,{clientId:OTHER,now:NOW}).map(i=>i.repo),['o/r5','o/r5']);
  }finally{t.db.close();}
});

test('MONITORS_MISSING va al final, el orden es fijo y la lista se corta en 20',()=>{
  const t=setup();
  try{
    assert.deepEqual(t.work({eventNamesMissing:EVENTS}),[{kind:'MONITORS_MISSING',events:EVENTS}]);
    assert.match(pendingHint(t.work({eventNamesMissing:EVENTS})),/events\/subscribe/);
    assert.deepEqual(t.work({eventNamesMissing:[]}),[]);
    assert.deepEqual(t.work({eventNamesMissing:'zana.review.done'}),[],'solo una lista de nombres');
    assert.deepEqual(t.work({eventNamesMissing:[7,'zana.review.ready',null]}),[{kind:'MONITORS_MISSING',events:['zana.review.ready']}]);
    t.remote('m-one');t.activity('m-one',ME);
    t.ticket('t-fin',{state:'FINALIZED',verdict:'APPROVE',created:NOW-9000});
    t.ticket('t-otra',{mission:'m-otra',created:NOW-500});
    t.meta('zana:run:'+run(1).projectId,run(1));
    assert.deepEqual(t.work({mission:mission(),eventNamesMissing:EVENTS}).map(i=>i.kind),
      ['REVIEW_READY','REVIEW_DONE','MISSION_ACTIVE','MILESTONE_READY','MILESTONE_READY','MONITORS_MISSING']);
    for(let i=0;i<25;i++)t.ticket('t-'+String(i).padStart(2,'0'),{mission:'m-'+i,created:NOW-400+i});
    const items=t.work({mission:mission(),eventNamesMissing:EVENTS});
    assert.equal(items.length,MAX_PENDING);
    assert.equal(MAX_PENDING,20);
    assert.ok(items.every(i=>i.kind==='REVIEW_READY'),'lo que no cabe se corta por el final');
  }finally{t.db.close();}
});

test('pendingHint: una frase de hasta 200 caracteres para el primer ítem, o null',()=>{
  assert.equal(pendingHint([]),null);
  assert.equal(pendingHint(null),null);
  assert.equal(pendingHint([{kind:'OTRA_COSA'}]),null);
  const long='o/'+'r'.repeat(300);
  for(const item of [{kind:'REVIEW_READY',ticketId:'t'.repeat(300)},{kind:'REVIEW_DONE',verdict:'APPROVE',missionId:'m'.repeat(300)},
    {kind:'REVIEW_DONE',verdict:'REQUEST_CHANGES',missionId:'m'},{kind:'MISSION_ACTIVE',status:'ACTIVE'},{kind:'MISSION_ACTIVE',status:'CANCELLED'},
    {kind:'MILESTONE_READY',repo:long,milestoneId:'core'},{kind:'READY_TO_DELIVER',repo:long},{kind:'MONITORS_MISSING',events:[]}]){
    const hint=pendingHint([item,{kind:'REVIEW_READY',ticketId:'otro'}]);
    assert.ok(typeof hint==='string'&&hint.length>10&&hint.length<=200,item.kind);
    assert.match(hint,/zana_|events\/subscribe/,item.kind);
  }
});

test('zana_session_status trae pending y pendingHint, sigue siendo de solo lectura y tolera el fallo',async()=>{
  const f=await remoteFixture();
  try{
    const ready=await f.authorReady(),clientId=ready.author.clientId;
    const requested=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    assert.match(requested.ticket,/^ZR-/,requested.error);
    const ticketId=await remoteRead(db=>db.prepare('SELECT ticket_id FROM review_tickets WHERE mission_id=?').get(ready.missionId).ticket_id);
    // Una conversación nueva del mismo cliente se pone al día con una sola llamada.
    const fresh=await f.session('zana-chatgpt',clientId);
    const status=await f.call('zana_session_status',{},fresh);
    assert.equal(status.error,undefined,status.error);
    assert.deepEqual(status.pending[0],{kind:'REVIEW_READY',ticketId,repo:status.pending[0].repo,prNumber:status.pending[0].prNumber,missionId:ready.missionId});
    assert.match(status.pendingHint,/zana_review_claim/);
    assert.ok(status.pendingHint.length<=200);
    const kinds=status.pending.map(i=>i.kind);
    assert.deepEqual([kinds.includes('MISSION_ACTIVE'),kinds.at(-1)],[true,'MONITORS_MISSING']);
    assert.deepEqual(status.pending.at(-1).events,['zana.review.ready','zana.review.done','zana.project.milestone_done','zana.project.ready_to_deliver']);
    assert.equal(status.pendingError,undefined);
    assert.equal(status.session.id,fresh.sessionId,'el resto del estado no cambia');
    // Otro cliente OAuth no ve lo de este: solo que le faltan monitores.
    const stranger=await f.session('zana-chatgpt','zc_stranger');
    assert.deepEqual((await f.call('zana_session_status',{},stranger)).pending.map(i=>i.kind),['MONITORS_MISSING']);
    // Solo lectura: no marca escritora, así que esa misma sesión todavía puede reclamar el ticket.
    assert.equal((await f.call('zana_session_status',{},fresh)).writerMarked,false);
    assert.equal(await remoteRead(db=>db.prepare("SELECT COUNT(*) n FROM metadata WHERE key LIKE 'zana:session-writer:%' AND key LIKE ?").get('%'+fresh.sessionId).n),0);
    assert.equal((await f.call('zana_review_claim',{ticket:ticketId},fresh)).state,'CLAIMED');
    assert.ok(!(await f.call('zana_session_status',{},ready.author)).pending.some(i=>i.kind==='REVIEW_READY'),'reclamado, ya no espera revisor');
    // La revisión terminó pidiendo cambios: lo siguiente es la corrección.
    await remoteWrite(db=>db.prepare("UPDATE review_tickets SET state='FINALIZED',verdict='REQUEST_CHANGES' WHERE ticket_id=?").run(ticketId));
    const after=await f.call('zana_session_status',{},ready.author);
    assert.deepEqual(after.pending[0],{kind:'REVIEW_DONE',missionId:ready.missionId,verdict:'REQUEST_CHANGES',prNumber:after.pending[0].prNumber});
    assert.match(after.pendingHint,/zana_correction_start/);
    // Si no se puede calcular lo pendiente, el estado de la sesión se responde igual.
    await remoteWrite(db=>db.exec('ALTER TABLE review_tickets RENAME COLUMN author_client TO author_client_roto'));
    const broken=await f.call('zana_session_status',{},ready.author);
    assert.equal(broken.error,undefined,broken.error);
    assert.deepEqual([broken.pending,broken.pendingHint],[[],null]);
    assert.match(broken.pendingError,/^PENDING_UNAVAILABLE: /);
    assert.ok(broken.pendingError.length<=300);
    assert.equal(broken.session.id,ready.author.sessionId);
    assert.equal(broken.activeMission.id,ready.missionId);
  }finally{await f.cleanup();}
});
