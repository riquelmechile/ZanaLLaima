// Correcciones tras la doble revisión de la vía rápida 0.11: la revisora liberada conserva el solo
// lectura y el monitor su claim previo; la gracia no revive suscripciones legacy vencidas; un aviso
// adoptado no se pierde al borrar su suscripción; contadores de recordatorio, páginas leídas y
// pendientes de un cliente ajeno; borrador tolerante en bootstrap, lista `truncated`, convergencia
// de zana-4r y el último PENDING de zana_checks_status.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {remoteFixture,readDiff,sha} from './helpers/remote-fixture.mjs';
import {remoteRead,remoteWrite,transact} from '../src/store.mjs';
import {REVIEW_EVENT,subscribeEvent,unsubscribeEvent,queueEvent,flushEvents,eventStatus,missingEvents,dropClientEvents} from '../src/mcp-events.mjs';
import {createReview,claimProcedure,clearReminders,CLAIM_PROCEDURE,REMIND_KEY,LENSES} from '../src/remote-review.mjs';
import {sessionReviews,reviewerMonitorStatus,priorClaims,rememberPriorClaim,pruneRemote,PRIOR_CLAIM_KEY,MAX_PRIOR_CLAIMS} from '../src/remote-state.mjs';
import {pendingWork,pendingHint} from '../src/pending-work.mjs';
import {remoteConfig} from '../src/remote-config.mjs';
import {draftProjectPlan,planNotices,startDiscovery,answerDiscovery,NOTICE_KEYS,REPORT_KEYS} from '../src/project-discovery.mjs';
import {canonicalPlan,prepareBootstrap} from '../src/project-bootstrap.mjs';
import {createProjectWorkspace,updateProjectWorkspace} from '../src/project-workspace.mjs';
import {createChecks} from '../src/checks.mjs';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const lens=(name,findings=[])=>({lens:name,findings,evidence:['revisado '+name]});
const four=()=>LENSES.map(l=>lens(l));
const tickets=()=>remoteRead(db=>db.prepare('SELECT * FROM review_tickets ORDER BY rowid').all());
const counter=id=>remoteRead(db=>db.prepare('SELECT value FROM metadata WHERE key=?').get(REMIND_KEY+id)?.value??null);
const setCounter=(id,n)=>remoteWrite(db=>db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(REMIND_KEY+id,String(n)));
const ago=minutes=>new Date(Date.now()-minutes*60_000).toISOString();
// El ticket y la sesión revisora dejan de dar señales de vida hace `minutes` minutos (el plazo por defecto es 30).
const idle=(id,sessionId,minutes=45)=>remoteWrite(db=>{
  db.prepare('UPDATE review_tickets SET updated_at=? WHERE ticket_id=?').run(ago(minutes),id);
  db.prepare('UPDATE remote_sessions SET last_seen_at=? WHERE session_id=?').run(ago(minutes),sessionId);
});
async function claimed(f){
  const ready=await f.authorReady();
  const req=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
  assert.equal(req.error,undefined,req.error);
  const reviewer=await f.session();
  const claim=await f.call('zana_review_claim',{ticket:req.ticket},reviewer);
  assert.equal(claim.error,undefined,claim.error);
  return {ready,req,reviewer,claim,id:claim.ticketId};
}

// ---------- 1. Claim liberado que reclama otra sesión ----------

test('W1: la revisora liberada sigue en solo lectura cuando otra sesión reclama el ticket, y no puede revisarlo',async()=>{
  const f=await remoteFixture();
  try{
    const {ready,req,reviewer:A,id}=await claimed(f);
    const reviews=session=>remoteRead(db=>sessionReviews(db,session.sessionId,ready.missionId));
    await idle(id,A.sessionId);
    assert.equal((await f.runtime.review.expire()).released,1);
    // La liberación anota el claim aparte, en la misma transacción.
    const noted=await remoteRead(db=>priorClaims(db,A.sessionId));
    assert.deepEqual(noted.map(x=>[x.ticketId,x.missionId,typeof x.claimedAt]),[[id,ready.missionId,'string']]);
    // La misma sesión lo vuelve a reclamar y se libera otra vez: una sola entrada por ticket.
    assert.equal((await f.call('zana_review_claim',{ticket:req.ticket},A)).state,'CLAIMED');
    await idle(id,A.sessionId);
    assert.equal((await f.runtime.review.expire()).released,1);
    assert.equal((await remoteRead(db=>priorClaims(db,A.sessionId))).length,1);
    const B=await f.session();
    const second=await f.call('zana_review_claim',{ticket:req.ticket},B);
    assert.equal(second.error,undefined,second.error);
    assert.equal((await tickets())[0].reviewer_session,B.sessionId,'la columna solo guarda el último claim');
    // La sesión liberada sigue en solo lectura sobre la misión (y solo sobre esa).
    assert.deepEqual([await reviews(A),await reviews(B),await reviews(ready.author)],[true,true,false]);
    assert.equal(await remoteRead(db=>sessionReviews(db,A.sessionId,'otra-mision')),false);
    assert.match((await f.call('zana_memory_save',{missionId:ready.missionId,kind:'decision',topic:'nota',body:'nota de una revisora liberada'},A)).error,/REVIEWER_READ_ONLY/);
    assert.match((await f.call('zana_mission_adopt',{missionId:ready.missionId},A)).error,/REVIEWER_READ_ONLY/);
    // Y no puede leer, enviar lentes ni finalizar el ticket que ya tomó otra.
    assert.match((await f.call('zana_review_diff',{ticket:req.ticket,page:0},A)).error,/^NOT_REVIEWER/);
    assert.match((await f.call('zana_review_lens_submit',{ticket:req.ticket,...lens('risk')},A)).error,/^NOT_REVIEWER/);
    assert.match((await f.call('zana_review_finalize',{ticket:req.ticket,execution:'PARALLEL_SUBAGENTS',lenses:four()},A)).error,/^NOT_REVIEWER/);
    assert.match((await f.call('zana_review_claim',{ticket:req.ticket},A)).error,/^TICKET_ALREADY_CLAIMED/);
    assert.deepEqual(await remoteRead(db=>db.prepare('SELECT lens_id FROM review_receipts WHERE review_id=?').all(id)),[]);
    await readDiff(f.call,req.ticket,B);
    const done=await f.call('zana_review_finalize',{ticket:req.ticket,execution:'PARALLEL_SUBAGENTS',lenses:four()},B);
    assert.deepEqual([done.error,done.state,done.event],[undefined,'FINALIZED','APPROVE']);
    assert.equal(await reviews(A),true,'tampoco después de finalizado');
  }finally{await f.cleanup();}
});

test('W2: el monitor conserva su claim previo aunque otra sesión reclame el ticket que se le liberó',async()=>{
  const f=await remoteFixture();
  try{
    const ready=await f.authorReady();
    const req=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    assert.equal(req.error,undefined,req.error);
    const monitor=await f.session();
    const first=await f.call('zana_review_claim',{},monitor);
    assert.equal(first.error,undefined,first.error);
    const id=first.ticketId,status=()=>remoteRead(db=>reviewerMonitorStatus(db,monitor.sessionId));
    assert.deepEqual(await status(),{writerMarked:false,reviewerMonitorEligible:true});
    await idle(id,monitor.sessionId);
    assert.equal((await f.runtime.review.expire()).released,1);
    // Un ticket liberado por otra vía (sin la anotación): el claim que pisa reviewer_session la deja igual.
    await remoteWrite(db=>db.prepare('DELETE FROM metadata WHERE key=?').run(PRIOR_CLAIM_KEY+monitor.sessionId));
    const other=await f.session();
    assert.equal((await f.call('zana_review_claim',{},other)).error,undefined);
    assert.deepEqual((await remoteRead(db=>priorClaims(db,monitor.sessionId))).map(x=>x.ticketId),[id]);
    assert.deepEqual(await status(),{writerMarked:false,reviewerMonitorEligible:true});
    // Sin la anotación sería NO_PRIOR_CLAIM (y SESSION_PREDATES_TICKET en el próximo ticket).
    await remoteWrite(db=>db.prepare('DELETE FROM metadata WHERE key=?').run(PRIOR_CLAIM_KEY+monitor.sessionId));
    assert.equal((await status()).reviewerMonitorReason,'NO_PRIOR_CLAIM');
    // Un claim anterior a la creación de la sesión no cuenta, igual que en la columna.
    await remoteWrite(db=>rememberPriorClaim(db,monitor.sessionId,{ticketId:id,missionId:ready.missionId,claimedAt:'2000-01-01T00:00:00.000Z'}));
    assert.equal((await status()).reviewerMonitorReason,'NO_PRIOR_CLAIM');
  }finally{await f.cleanup();}
});

test('claims liberados: lista acotada a 50, tolera valores corruptos y se borra con sus tickets',async()=>{
  const f=await remoteFixture();
  try{
    await f.session();
    await remoteWrite(db=>{
      const set=value=>db.prepare('UPDATE metadata SET value=? WHERE key=?').run(value,PRIOR_CLAIM_KEY+'sess-prior-x');
      assert.deepEqual(priorClaims(db,'sess-prior-x'),[]);
      assert.equal(sessionReviews(null,'sess-prior-x','m'),false);
      rememberPriorClaim(db,null,{ticketId:'t',missionId:'m'});
      rememberPriorClaim(db,'',{ticketId:'t',missionId:'m'});
      assert.equal(db.prepare('SELECT COUNT(*) n FROM metadata WHERE key LIKE ?').get(PRIOR_CLAIM_KEY+'%').n,0,'sin sesión no se anota nada');
      for(let i=0;i<MAX_PRIOR_CLAIMS+5;i++)rememberPriorClaim(db,'sess-prior-x',{ticketId:'t'+i,missionId:'m'+i,claimedAt:'2026-12-01T00:00:00.000Z'});
      let list=priorClaims(db,'sess-prior-x');
      assert.deepEqual([MAX_PRIOR_CLAIMS,list.length,list[0].ticketId,list.at(-1).ticketId],[50,50,'t5','t54']);
      // Repetir un ticket no duplica: pasa al final; sin claimedAt se anota el momento actual.
      rememberPriorClaim(db,'sess-prior-x',{ticketId:'t10',missionId:'m10'});
      list=priorClaims(db,'sess-prior-x');
      assert.deepEqual([list.length,list.at(-1).ticketId,list.filter(x=>x.ticketId==='t10').length],[50,'t10',1]);
      assert.match(list.at(-1).claimedAt,/^\d{4}-\d\d-\d\dT/);
      assert.equal(sessionReviews(db,'sess-prior-x','m10'),true);
      for(const corrupt of ['{no es json','{"a":1}','"texto"']){set(corrupt);assert.deepEqual(priorClaims(db,'sess-prior-x'),[],corrupt);}
      set(JSON.stringify([null,{ticketId:1,missionId:'m'},{ticketId:'t',missionId:'m'},{ticketId:'ok',missionId:'m',claimedAt:'2026-12-01T00:00:00.000Z'}]));
      assert.deepEqual(priorClaims(db,'sess-prior-x').map(x=>x.ticketId),['ok']);
      // Retención: la anotación dura lo que su ticket. Dos tickets terminales viejos de una misión que no
      // es la activa se podan; queda la entrada del ticket reciente y se borra la clave que quedó vacía.
      const put=(id,updated)=>db.prepare('INSERT INTO review_tickets(ticket_id,code_hash,mission_id,repo,pr_number,sha,author_session,created_at,expires_at,state,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(id,'hash-'+id,'m-vieja','o/r',1,sha('a'),'sess-autora',updated,updated,'EXPIRED',updated);
      const old=new Date(Date.now()-200*86_400_000).toISOString();
      put('viejo-1',old);put('viejo-2',old);put('reciente',new Date().toISOString());
      db.prepare('DELETE FROM metadata WHERE key=?').run(PRIOR_CLAIM_KEY+'sess-prior-x');
      rememberPriorClaim(db,'sess-prior-a',{ticketId:'viejo-1',missionId:'m-vieja'});
      rememberPriorClaim(db,'sess-prior-b',{ticketId:'viejo-2',missionId:'m-vieja'});
      rememberPriorClaim(db,'sess-prior-b',{ticketId:'reciente',missionId:'m-vieja'});
      pruneRemote(db);
      assert.deepEqual(db.prepare('SELECT ticket_id FROM review_tickets ORDER BY ticket_id').all().map(r=>r.ticket_id),['reciente']);
      assert.deepEqual(db.prepare('SELECT key FROM metadata WHERE key LIKE ? ORDER BY key').all(PRIOR_CLAIM_KEY+'%').map(r=>r.key),[PRIOR_CLAIM_KEY+'sess-prior-b']);
      assert.deepEqual(priorClaims(db,'sess-prior-b').map(x=>x.ticketId),['reciente']);
      // Sin tickets que podar, las anotaciones no se tocan.
      pruneRemote(db);
      assert.equal(sessionReviews(db,'sess-prior-b','m-vieja'),true);
    });
  }finally{await f.cleanup();}
});

// ---------- 2 y 3. Avisos (base en memoria, anfitrión de mentira) ----------

const DAY=86_400_000,T0=Date.parse('2026-12-01T12:00:00Z');
const SECRET='whsec_'+Buffer.alloc(32,5).toString('base64'),HOOK='https://hooks.chatgpt.test.openai.com/fix/';
const me={clientId:'zc_one',host:'zana-chatgpt'},stranger={clientId:'zc_two',host:'zana-chatgpt'};
const ticket=n=>String(n).padStart(8,'0')+'-1111-4111-8111-111111111111';
const iso=ms=>new Date(ms).toISOString();
function events(){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const posts=[],status=new Map();
  const post=async(url,headers,body)=>{
    const parsed=JSON.parse(body);
    if(parsed.type==='verification')return {status:200,body:JSON.stringify({challenge:parsed.challenge})};
    posts.push({url,body:parsed});
    return {status:status.get(url)??200,body:'{}'};
  };
  const rw=async fn=>fn(db);
  const subscribe=(path,{identity=me,name=REVIEW_EVENT,now=T0,ttlMs}={})=>subscribeEvent({rw,post,identity,now:()=>now,
    input:{name,arguments:{host:identity.host},delivery:{mode:'webhook',url:HOOK+path,secret:SECRET},...(ttlMs===undefined?{}:{ttlMs})}});
  const unsubscribe=(path,{identity=me,name=REVIEW_EVENT,now=T0}={})=>unsubscribeEvent(db,{identity,now,
    input:{name,arguments:{host:identity.host},delivery:{mode:'webhook',url:HOOK+path}}});
  const flush=(now=T0)=>flushEvents({rw,post,now:()=>now,limit:20});
  const stored=prefix=>db.prepare('SELECT value FROM metadata WHERE key LIKE ? ORDER BY key').all('zana:'+prefix+':%').map(r=>JSON.parse(r.value));
  const putRow=(prefix,row)=>db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES(?,?)').run('zana:'+prefix+':'+row.id,JSON.stringify(row));
  const queue=(n,extra={})=>queueEvent(db,{clientId:me.clientId,ticketId:ticket(n),now:T0,...extra});
  const sub=(id,expires,extra={})=>({schema:'zana.evsub.v1',id,ownerClient:me.clientId,host:me.host,name:REVIEW_EVENT,url:HOOK+id,secret:SECRET,
    expiresAt:iso(expires),ttlMs:DAY,verifiedAt:iso(T0-DAY),...extra});
  const out=(id,subId,n,extra={})=>({schema:'zana.evout.v1',id,notice:id,subId,ticketId:ticket(n),name:REVIEW_EVENT,data:{ticketId:ticket(n)},
    state:'PENDING',attempts:2,nextAt:T0,lastStatus:500,terminalAt:null,queuedAt:T0,...extra});
  return {db,rw,post,posts,status,subscribe,unsubscribe,flush,stored,putRow,queue,sub,out};
}
const legacyRow=expires=>({schema:'zana.evsub.v1',id:'sub_legacy',ownerClient:me.clientId,host:me.host,url:HOOK+'vieja',secret:SECRET,
  expiresAt:iso(expires),verifiedAt:iso(T0-9*DAY)});

test('W3: una suscripción legacy (sin ttlMs) ya vencida no recibe avisos ni se renueva',async()=>{
  const t=events();
  try{
    t.putRow('evsub',legacyRow(T0-2*DAY));
    const s=eventStatus(t.db,{now:T0});
    assert.deepEqual([s.subscriptions,s.graced,s.missing.includes(REVIEW_EVENT)],[0,0,true],'vencida y sin gracia: ni viva ni en gracia');
    assert.equal(missingEvents(t.db,{clientId:me.clientId,now:T0}).includes(REVIEW_EVENT),true);
    // El aviso no sale hacia ella: queda guardado para la próxima suscripción y la fila vencida se limpia.
    assert.equal(t.queue(1),0);
    assert.equal(await t.flush(),0);
    assert.deepEqual([t.posts.length,t.stored('evsub').length,t.stored('evout').map(d=>d.state)],[0,0,['UNDELIVERED']]);
    // Lo que tenía pendiente una legacy vencida se cierra si nadie más puede recibirlo.
    t.putRow('evsub',legacyRow(T0-1));
    t.putRow('evout',t.out('evt_pendiente','sub_legacy',2));
    assert.equal(await t.flush(),0);
    assert.deepEqual(t.stored('evout').filter(d=>d.id==='evt_pendiente').map(d=>[d.state,d.failureReason]),[['FAILED','SUBSCRIPTION_INACTIVE']]);
    // Venció mientras el aviso iba en camino: la entrega aceptada no la revive.
    t.putRow('evsub',legacyRow(T0+1000));
    assert.equal(t.queue(3),1);
    let clock=T0;
    const late=async(url,headers,body)=>{clock=T0+2000;return t.post(url,headers,body);};
    assert.equal(await flushEvents({rw:t.rw,post:late,now:()=>clock,limit:1}),1);
    assert.deepEqual(t.stored('evsub').map(x=>[x.ttlMs,x.expiresAt]),[[undefined,iso(T0+1000)]]);
    assert.equal(t.queue(4,{now:T0+3000}),0,'ya vencida: el siguiente aviso no sale hacia ella');
    assert.equal(t.stored('evsub').length,0);
  }finally{t.db.close();}
});

test('W3: una legacy todavía viva funciona y queda con ttlMs (7 días), renovación deslizante y gracia desde su primera entrega aceptada',async()=>{
  const t=events();
  try{
    t.putRow('evsub',legacyRow(T0+DAY));
    const s=eventStatus(t.db,{now:T0});
    assert.deepEqual([s.subscriptions,s.graced,s.missing.includes(REVIEW_EVENT)],[1,0,false]);
    // Una entrega rechazada no la convierte.
    t.status.set(HOOK+'vieja',503);
    assert.equal(t.queue(1),1);
    assert.equal(await t.flush(),1);
    assert.deepEqual(t.stored('evsub').map(x=>[x.ttlMs,x.expiresAt]),[[undefined,iso(T0+DAY)]]);
    t.status.delete(HOOK+'vieja');
    assert.equal(await t.flush(T0+60_000),1);
    assert.deepEqual(t.stored('evsub').map(x=>[x.ttlMs,x.expiresAt]),[[7*DAY,iso(T0+60_000+7*DAY)]]);
    // Ya con ttlMs: vencida hace 10 días sigue recibiendo (gracia) y se renueva.
    const later=T0+60_000+17*DAY;
    assert.deepEqual([eventStatus(t.db,{now:later}).graced,t.queue(2,{now:later}),await t.flush(later)],[1,1,1]);
    assert.equal(t.stored('evsub')[0].expiresAt,iso(later+7*DAY));
    // Una legacy viva con vencimiento lejano toma su ttlMs sin acortar lo que ya tenía.
    t.putRow('evsub',{...legacyRow(later+20*DAY)});
    assert.equal(t.queue(3,{now:later}),1);
    assert.equal(await t.flush(later),1);
    assert.deepEqual(t.stored('evsub').map(x=>[x.ttlMs,x.expiresAt]),[[7*DAY,iso(later+20*DAY)]]);
  }finally{t.db.close();}
});

test('W4: el aviso adoptado por una suscripción que se da de baja pasa a otra viva del mismo cliente y nombre',async()=>{
  const t=events();
  try{
    assert.equal(t.queue(1),0,'sin suscripción queda guardado');
    t.status.set(HOOK+'s1',500);
    await t.subscribe('s1');
    assert.equal(await t.flush(),1);
    assert.deepEqual(t.stored('evout').map(d=>[d.state,d.attempts]),[['PENDING',1]],'adoptado por s1 y en reintento: solo s1 lo tiene');
    await t.subscribe('s2',{now:T0+1});
    const s2=t.stored('evsub').find(s=>s.url===HOOK+'s2').id;
    t.unsubscribe('s1',{now:T0+2});
    assert.deepEqual(t.stored('evout').map(d=>[d.state,d.attempts,d.subId,d.ticketId]),[['PENDING',0,s2,ticket(1)]]);
    assert.equal(await t.flush(T0+3),1);
    assert.deepEqual([t.posts.at(-1).url,t.posts.at(-1).body.data,t.stored('evout')[0].state],[HOOK+'s2',{ticketId:ticket(1)},'ACCEPTED']);
    // Si la otra suscripción ya tiene su copia, la de la que se va se cierra (no se duplica).
    await t.subscribe('s3',{now:T0+4});
    assert.equal(t.queue(2,{now:T0+5}),2);
    t.unsubscribe('s2',{now:T0+6});
    assert.deepEqual(t.stored('evout').filter(d=>d.ticketId===ticket(2)).map(d=>d.state),['PENDING']);
    assert.equal(await t.flush(T0+7),1);
    assert.equal(t.posts.filter(p=>p.body.data.ticketId===ticket(2)).length,1);
    // Sin ninguna otra suscripción del cliente para ese nombre, vuelve a quedar guardado.
    t.status.set(HOOK+'s3',500);
    assert.equal(t.queue(3,{now:T0+8}),1);
    await t.flush(T0+8);
    await t.subscribe('ajena',{identity:stranger,now:T0+9});
    t.unsubscribe('s3',{now:T0+9});
    assert.deepEqual(t.stored('evout').filter(d=>d.ticketId===ticket(3)).map(d=>[d.state,d.subId,d.ownerClient]),[['UNDELIVERED',null,me.clientId]]);
    // Cliente revocado: no se reasigna ni se guarda nada.
    await t.subscribe('s4',{now:T0+10});await t.subscribe('s5',{now:T0+11});
    assert.equal(dropClientEvents(t.db,{clientId:me.clientId,now:T0+12}),2);
    assert.deepEqual(t.stored('evout').filter(d=>d.ticketId===ticket(3)).map(d=>[d.state,d.failureReason]),[['FAILED','SUBSCRIPTION_INACTIVE']]);
  }finally{t.db.close();}
});

test('W4: con 410 o al limpiar una suscripción vencida el aviso se reasigna a la mejor candidata (viva, la que vence más tarde)',async()=>{
  const t=events();
  try{
    // Candidatas del mismo cliente y nombre: una en gracia, tres vivas (dos empatadas en vencimiento).
    for(const row of [t.sub('sub_drop',T0+DAY),t.sub('sub_graced',T0-DAY),t.sub('sub_short',T0+5*DAY),t.sub('sub_b',T0+9*DAY),t.sub('sub_a',T0+9*DAY),
      t.sub('sub_ajena',T0+20*DAY,{ownerClient:stranger.clientId}),t.sub('sub_otro_nombre',T0+20*DAY,{name:'zana.review.done'})])t.putRow('evsub',row);
    t.putRow('evout',t.out('evt_x','sub_drop',4));
    t.status.set(HOOK+'sub_drop',410);
    assert.equal(await t.flush(),2,'el 410 lo reasigna y el mismo vaciado lo entrega');
    assert.deepEqual(t.posts.map(p=>p.url),[HOOK+'sub_drop',HOOK+'sub_a']);
    assert.deepEqual(t.stored('evout').map(d=>[d.id,d.state,d.subId]),[['evt_x','ACCEPTED','sub_a']]);
    assert.equal(t.stored('evsub').some(s=>s.id==='sub_drop'),false);
    // Solo queda una candidata en gracia: también sirve.
    for(const id of ['sub_short','sub_b','sub_a'])t.db.prepare('DELETE FROM metadata WHERE key=?').run('zana:evsub:'+id);
    t.putRow('evsub',t.sub('sub_drop',T0+DAY));
    t.putRow('evout',t.out('evt_y','sub_drop',5));
    assert.equal(await t.flush(),2);
    assert.deepEqual(t.stored('evout').filter(d=>d.id==='evt_y').map(d=>[d.state,d.subId]),[['ACCEPTED','sub_graced']]);
    // Limpieza: una legacy vencida con un aviso que nadie más tiene; la viva del mismo cliente lo recibe.
    t.putRow('evsub',{...legacyRow(T0-1),name:REVIEW_EVENT});
    t.putRow('evsub',t.sub('sub_viva',T0+3*DAY));
    t.putRow('evout',t.out('evt_z','sub_legacy',6));
    assert.equal(await t.flush(),1);
    assert.deepEqual([t.posts.at(-1).url,t.stored('evsub').some(s=>s.id==='sub_legacy')],[HOOK+'sub_viva',false]);
    assert.deepEqual(t.stored('evout').filter(d=>d.id==='evt_z').map(d=>[d.state,d.subId]),[['ACCEPTED','sub_viva']]);
  }finally{t.db.close();}
});

// ---------- 4. Liberación por inactividad: 30 minutos ----------

test('W5: ZANA_REVIEW_CLAIM_IDLE_MINUTES vale 30 por defecto y el claim lo dice en procedure',async()=>{
  assert.equal(remoteConfig({ZANA_GITHUB_REPOS:'o/r'}).reviewClaimIdleMinutes,30);
  assert.match(read('deploy/zanallaima.env.example'),/^ZANA_REVIEW_CLAIM_IDLE_MINUTES=30$/m);
  assert.match(read('docs/deploy-remote.md'),/`ZANA_REVIEW_CLAIM_IDLE_MINUTES` \| no \| Minutos sin actividad de la revisora \(30 por defecto/);
  assert.equal(claimProcedure(0),CLAIM_PROCEDURE,'desactivada: sin plazo');
  assert.equal(claimProcedure(12),CLAIM_PROCEDURE+' Si pasan 12 min sin llamar tools de revisión (claim, diff, finalize), el ticket se libera: hay que reclamarlo otra vez y releer el diff.');
  assert.match(read('skills/zana-4r/SKILL.md'),/Tras ~30 min sin tools de revisión \(plazo en `procedure`\) el ticket se libera: reclama otra vez y relee el diff/);
  for(const [envExtra,expected] of [[{},claimProcedure(30)],[{ZANA_REVIEW_CLAIM_IDLE_MINUTES:'0'},CLAIM_PROCEDURE]]){
    const f=await remoteFixture({envExtra});
    try{
      const {claim,reviewer,id}=await claimed(f);
      assert.equal(claim.procedure,expected);
      // 25 minutos sin actividad ya no liberan (antes el plazo era 20); 31 sí, salvo desactivado.
      await idle(id,reviewer.sessionId,25);
      assert.equal((await f.runtime.review.expire()).released,0);
      await idle(id,reviewer.sessionId,31);
      assert.equal((await f.runtime.review.expire()).released,expected===CLAIM_PROCEDURE?0:1);
    }finally{await f.cleanup();}
  }
});

// ---------- 5. Menores ----------

test('el contador de recordatorios se borra al reemplazar el ticket, con STALE_SHA y al abandonarlo',async()=>{
  const f=await remoteFixture();
  try{
    const ready=await f.authorReady();
    const first=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    assert.equal(first.error,undefined,first.error);
    const old=(await tickets())[0].ticket_id;
    // Un recordatorio deja el contador en 1.
    await remoteWrite(db=>db.prepare('UPDATE review_tickets SET expires_at=? WHERE ticket_id=?').run(ago(1),old));
    assert.equal((await f.runtime.review.expire()).reminded,1);
    assert.equal(await counter(old),'1');
    // Un request nuevo reemplaza el ticket: su contador no sobrevive al siguiente barrido.
    const second=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    assert.equal(second.error,undefined,second.error);
    assert.deepEqual((await tickets()).map(t=>t.state),['ABANDONED','OPEN']);
    assert.deepEqual(await f.runtime.review.expire(),{expired:0,queued:0,released:0,reminded:0});
    assert.equal(await counter(old),null);
    // El de un ticket OPEN o CLAIMED se conserva; el de uno que ya no existe se limpia.
    const live=(await tickets())[1].ticket_id,ghost=randomUUID();
    await setCounter(live,2);await setCounter(ghost,5);
    await f.runtime.review.expire();
    assert.deepEqual([await counter(live),await counter(ghost)],['2',null]);
    // STALE_SHA al finalizar: el head se movió.
    const reviewer=await f.session();
    assert.equal((await f.call('zana_review_claim',{ticket:second.ticket},reviewer)).error,undefined);
    await readDiff(f.call,second.ticket,reviewer);
    await f.runtime.review.expire();
    assert.equal(await counter(live),'2','CLAIMED lo conserva');
    f.api.state.push(ready.branch,sha('c'));
    const stale=await f.call('zana_review_finalize',{ticket:second.ticket,execution:'PARALLEL_SUBAGENTS',lenses:four()},reviewer);
    assert.equal(stale.state,'STALE_SHA');
    assert.equal(await counter(live),null);
    // clearReminders es idempotente y solo toca su ticket.
    await setCounter(live,3);await setCounter(old,4);
    await remoteWrite(db=>{clearReminders(db,live);clearReminders(db,live);});
    assert.deepEqual([await counter(live),await counter(old)],[null,'4']);
    // Abandono del operador.
    const gone=await f.runtime.review.abandon(old,{host:'operator',sessionId:'operator-cli'});
    assert.deepEqual([gone.state,await counter(old)],['ABANDONED',null]);
  }finally{await f.cleanup();}
});

test('zana_review_diff marca páginas leídas solo si la sesión sigue teniendo el ticket CLAIMED',async()=>{
  const f=await remoteFixture();
  try{
    const {reviewer,id}=await claimed(f);
    const other=await f.session();
    const pages=()=>remoteRead(db=>db.prepare('SELECT page,read_at FROM review_diff_pages WHERE ticket_id=? ORDER BY page').all(id));
    // Una instancia sin caché de diff: la lectura de GitHub es el momento en que el claim cambia de manos.
    let during=async()=>{};
    const bare=createReview({config:{claimTtlMinutes:240,reviewClaimIdleMinutes:30,reviewRemindMinutes:15},remoteWrite,remoteRead,transact,
      missionContext:async()=>({base:'main'}),
      github:{compareDiffMeasured:async()=>{await during();return {text:'diff --git a/x b/x\n+1\n',bytes:22};}}});
    const fresh=()=>remoteWrite(db=>db.prepare('DELETE FROM review_diff_pages WHERE ticket_id=?').run(id));
    // (a) El claim se liberó mientras se leía: TICKET_NOT_CLAIMED y ninguna página marcada.
    await fresh();
    during=()=>remoteWrite(db=>db.prepare("UPDATE review_tickets SET state='OPEN' WHERE ticket_id=?").run(id));
    await assert.rejects(bare.diff({ticket:id,page:0},reviewer),/TICKET_NOT_CLAIMED: ticket is OPEN/);
    assert.deepEqual((await pages()).map(p=>p.read_at),[null]);
    // (b) Otra sesión lo reclamó mientras se leía: NOT_REVIEWER y ninguna página marcada.
    await remoteWrite(db=>db.prepare("UPDATE review_tickets SET state='CLAIMED' WHERE ticket_id=?").run(id));
    const second=createReview({config:{claimTtlMinutes:240,reviewClaimIdleMinutes:30,reviewRemindMinutes:15},remoteWrite,remoteRead,transact,
      missionContext:async()=>({base:'main'}),
      github:{compareDiffMeasured:async()=>{
        await remoteWrite(db=>db.prepare('UPDATE review_tickets SET reviewer_session=? WHERE ticket_id=?').run(other.sessionId,id));
        return {text:'diff --git a/x b/x\n+1\n',bytes:22};}}});
    await assert.rejects(second.diff({ticket:id,page:0},reviewer),/NOT_REVIEWER: only the session that claimed the ticket may read its diff/);
    assert.deepEqual((await pages()).map(p=>p.read_at),[null]);
    // (c) Sin cambios, la dueña del claim sí las marca.
    const read=await second.diff({ticket:id,pages:[0]},other);
    assert.deepEqual([read.unread,read.pages.map(p=>p.page)],[[],[0]]);
    assert.equal(typeof (await pages())[0].read_at,'string');
  }finally{await f.cleanup();}
});

test('pendiente: si no se puede determinar de quién es la misión del slot, solo se dice que está ocupado',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE review_tickets(ticket_id TEXT PRIMARY KEY,mission_id TEXT,repo TEXT,pr_number INTEGER,state TEXT,verdict TEXT,
        author_client TEXT,created_at TEXT,expires_at TEXT);
      CREATE TABLE remote_missions(mission_id TEXT PRIMARY KEY,repo TEXT,branch TEXT,code_units TEXT);
      CREATE TABLE remote_activity(seq INTEGER PRIMARY KEY AUTOINCREMENT,mission_id TEXT,client_id TEXT);`);
    db.prepare('INSERT INTO review_tickets VALUES(?,?,?,?,?,?,?,?,?)').run('t-1','m-one','o/secreto',7,'FINALIZED','APPROVE','zc_dueno',iso(T0-1000),iso(T0+DAY));
    db.prepare('INSERT INTO remote_missions VALUES(?,?,?,?)').run('m-one','o/secreto','zana/m-one','["code"]');
    const mission={id:'m-one',units:[{id:'code',status:'DONE'}]};
    const work=clientId=>pendingWork(db,{clientId,mission,now:T0});
    // Actividad podada: ni veredicto, ni PR, ni repo, ni rama, ni estado, para nadie.
    for(const client of ['zc_otro','zc_dueno']){
      const items=work(client);
      assert.deepEqual(items,[{kind:'MISSION_ACTIVE',missionId:'m-one'}],client);
      assert.doesNotMatch(JSON.stringify(items),/secreto|APPROVE|REVIEW_DONE|prNumber/);
      assert.match(pendingHint(items),/^Hay una misión en el slot: zana_mission_status/);
    }
    // Con actividad, solo su cliente ve la revisión terminada y los datos de la misión.
    db.prepare('INSERT INTO remote_activity(mission_id,client_id) VALUES(?,?)').run('m-one','zc_dueno');
    assert.deepEqual(work('zc_otro'),[]);
    assert.deepEqual(work('zc_dueno'),[{kind:'REVIEW_DONE',missionId:'m-one',verdict:'APPROVE',prNumber:7},
      {kind:'MISSION_ACTIVE',missionId:'m-one',repo:'o/secreto',branch:'zana/m-one',status:'ACTIVE'}]);
  }finally{db.close();}
});

// ---------- 6 y 7. Borrador tolerante: avisos fuera del plan y lista `truncated` ----------

const IDEA='Crear una plataforma segura de pedidos para pequeñas tiendas.';
const brief=()=>answerDiscovery(startDiscovery(IDEA),{goal:'Gestionar pedidos y comprobantes',users:'Vendedores y administradores',
  platform:'Web responsive',features:'Pedidos, catálogo y exportación',data:'Sí, información de clientes'});
const options=()=>[
  {id:'a',technology:'TypeScript + PostgreSQL',rationale:'Integración web y datos relacionales',benefits:'Ecosistema y tipos',tradeoffs:'Requiere runtime Node',
    sources:[{title:'TypeScript Handbook',url:'https://www.typescriptlang.org/docs/',checkedOn:'2026-11-10'}]},
  {id:'b',technology:'Go + PostgreSQL',rationale:'Servicios compilados y concurrencia',benefits:'Binario único',tradeoffs:'Menos reutilización con frontend',
    sources:[{title:'Go documentation',url:'https://go.dev/doc/',checkedOn:'2026-11-10'}]}];
const steps=()=>[{id:'core',objective:'Modelo y acceso seguro',acceptance:'Pruebas de autorización aprobadas',dependsOn:[]},
  {id:'ui',objective:'Interfaz',acceptance:'Flujos E2E aprobados',dependsOn:['core']}];
const PLAN_KEYS=['schema','brief','alternatives','selectedId','milestones','digest','approval'];
const raw=x=>JSON.parse(JSON.stringify(x));
// Borrador con un campo de más, un texto recortado por largo, uno solo normalizado y una fecha con hora.
const noisy=(from=brief())=>{
  const alternatives=options(),milestones=steps();
  alternatives[0].notes='nota';
  alternatives[0].rationale='r'.repeat(1500);
  alternatives[1].benefits=['Binario único','despliegue simple'];
  alternatives[1].sources[0].checkedOn='2026-11-10T12:30:00Z';
  milestones[1].acceptance='palabra '.repeat(200);
  return {brief:from,alternatives,selectedId:'a',milestones};
};

test('R3 W3: los textos recortados por largo van aparte en truncated; el digest de un plan válido no cambia',()=>{
  assert.deepEqual([[...REPORT_KEYS],[...NOTICE_KEYS]],[['ignoredFields','normalized'],['ignoredFields','normalized','truncated']]);
  const plan=draftProjectPlan(noisy(),{notices:true});
  assert.deepEqual(plan.truncated,['alternatives[0].rationale','milestones[1].acceptance']);
  assert.deepEqual(plan.normalized,['alternatives[0].rationale','alternatives[1].benefits','alternatives[1].sources[0].checkedOn','milestones[1].acceptance']);
  assert.deepEqual(plan.ignoredFields,['alternatives[0].notes']);
  assert.equal(Object.isFrozen(plan.truncated),true);
  assert.deepEqual([plan.alternatives[0].rationale.length,plan.alternatives[0].rationale.endsWith('…'),plan.milestones[1].acceptance.length<=1000],[1000,true,true]);
  // Los avisos no entran al plan ni al digest: sin notices sale el mismo plan, solo con sus claves.
  const bare=draftProjectPlan(noisy());
  assert.deepEqual(Object.keys(bare),PLAN_KEYS);
  assert.equal(bare.digest,plan.digest);
  const {digest,approval,...payload}=bare;
  assert.equal(createHash('sha256').update(JSON.stringify(payload)).digest('hex'),digest);
  // Un plan que ya era válido: mismo digest con y sin avisos, y ninguna clave de aviso.
  const clean={brief:brief(),alternatives:options(),selectedId:'a',milestones:steps()};
  assert.deepEqual(Object.keys(draftProjectPlan(clean,{notices:true})),PLAN_KEYS);
  assert.equal(draftProjectPlan(clean,{notices:true}).digest,draftProjectPlan(clean).digest);
  // planNotices: truncated solo si hubo recortes; el plan ya recortado es canónico y no avisa.
  assert.deepEqual(planNotices({...clean,brief:bare.brief}),{ignoredFields:[],normalized:[]});
  assert.deepEqual(planNotices({...noisy(),brief:bare.brief}).truncated,['alternatives[0].rationale','milestones[1].acceptance']);
  assert.deepEqual(planNotices(raw(bare)),{ignoredFields:[],normalized:[]});
  // Normalizar sin recortar (solo sobraban espacios) no cuenta como recorte.
  const wide=draftProjectPlan({...clean,milestones:[{id:'core',objective:('a'+' '.repeat(30)).repeat(40),acceptance:'Tests',dependsOn:[]}]},{notices:true});
  assert.deepEqual([wide.normalized,wide.truncated],[['milestones[0].objective'],undefined]);
});

test('R3 W2: canonicalPlan y zana_bootstrap_prepare aceptan el borrador tolerante con sus claves de aviso',async()=>{
  const noticed=raw(draftProjectPlan(noisy(),{notices:true}));
  assert.deepEqual(Object.keys(noticed),[...PLAN_KEYS,'ignoredFields','normalized','truncated']);
  const canonical=canonicalPlan(noticed);
  assert.deepEqual([Object.keys(canonical),canonical.digest],[PLAN_KEYS,noticed.digest]);
  assert.deepEqual(Object.keys(noticed).length,10,'no muta lo que recibe');
  // Cada clave de aviso por separado, y también sin ninguna.
  const {ignoredFields,normalized,truncated,...clean}=noticed;
  for(const extra of [{},{ignoredFields},{normalized},{truncated:['x']}])assert.equal(canonicalPlan({...clean,...extra}).digest,noticed.digest);
  // Las claves de aviso no abren la puerta a nada más: otra clave, otro prototipo, contenido alterado.
  const invalid=(value,code)=>assert.throws(()=>canonicalPlan(value),e=>e.code===code,String(code));
  invalid({...noticed,comment:'listo'},'INVALID_PLAN');
  invalid(Object.assign(Object.create({heredado:1}),noticed),'INVALID_PLAN');
  invalid(null,'INVALID_PLAN');
  invalid([noticed],'INVALID_PLAN');
  invalid({...noticed,approval:'APPROVED'},'INVALID_PLAN');
  invalid({...noticed,selectedId:'b'},'PLAN_TAMPERED');
  const intent=prepareBootstrap(noticed,{owner:'o',name:'tienda'});
  assert.deepEqual([intent.planDigest,intent.status],[noticed.digest,'AWAITING_AUTHORIZATION']);
  // Por la tool: la respuesta entera de zana_project_plan_draft vuelve tal cual a zana_bootstrap_prepare.
  const f=await remoteFixture();
  try{
    const session=await f.session();
    const draft=await f.call('zana_project_plan_draft',raw(noisy()),session);
    assert.equal(draft.error,undefined,draft.error);
    assert.deepEqual(draft.truncated,['alternatives[0].rationale','milestones[1].acceptance']);
    const prepared=await f.call('zana_bootstrap_prepare',{plan:draft,owner:'o',name:'tienda'},session);
    assert.deepEqual([prepared.error,prepared.planDigest,prepared.status],[undefined,draft.digest,'AWAITING_AUTHORIZATION']);
    const rejected=await f.call('zana_bootstrap_prepare',{plan:{...draft,comment:'x'},owner:'o',name:'tienda'},session);
    assert.match(rejected.error,/INVALID_PLAN/);
  }finally{await f.cleanup();}
});

test('zana_workspace_update: truncated no cuenta como campo de más y vuelve con su ruta',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
    const client='oauth-operator-one';
    const w0=createProjectWorkspace(db,{clientId:client,idea:IDEA});
    const w1=updateProjectWorkspace(db,{clientId:client,workspaceId:w0.workspaceId,expectedVersion:0,answers:{
      goal:'Gestionar pedidos y comprobantes',users:'Vendedores y administradores',platform:'Web responsive',
      features:'Pedidos, catálogo y exportación',data:'Sí, información de clientes'}});
    const save=(plan,version)=>updateProjectWorkspace(db,{clientId:client,workspaceId:w0.workspaceId,expectedVersion:version,plan});
    const noticed=raw(draftProjectPlan(noisy(w1.brief),{notices:true}));
    // Llega la respuesta entera del borrador, con el texto original (sin recortar) de un campo.
    const sent={...noticed,alternatives:noticed.alternatives.map((o,i)=>i?o:{...o,rationale:'r'.repeat(1500)})};
    const stored=save(sent,1);
    assert.equal(stored.ignoredFields,undefined,'ignoredFields, normalized y truncated no son campos de más');
    assert.deepEqual([stored.normalized,stored.truncated],[['plan.alternatives[0].rationale'],['plan.alternatives[0].rationale']]);
    assert.deepEqual([Object.keys(stored.plan),stored.plan.digest],[PLAN_KEYS,noticed.digest]);
    // El plan ya canónico no trae avisos.
    const again=save(raw(stored.plan),2);
    assert.deepEqual([again.normalized,again.truncated,again.ignoredFields],[undefined,undefined,undefined]);
  }finally{db.close();}
});

// ---------- 8. Convergencia de zana-4r ----------

test('R3 W4: el claim trae previousSha y previousVerdict de la review finalizada anterior de la misión',async()=>{
  const f=await remoteFixture();
  try{
    const ready=await f.authorReady();
    const req=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    assert.equal(req.error,undefined,req.error);
    const reviewer=await f.session();
    // Ronda 1: no hay review anterior y las claves no vienen.
    const first=await f.call('zana_review_claim',{ticket:req.ticket},reviewer);
    assert.equal(first.error,undefined,first.error);
    assert.deepEqual(['previousSha' in first,'previousVerdict' in first],[false,false]);
    // Reviews finalizadas anteriores de la misma misión (y una de otra misión, que no cuenta).
    const put=(mission,commit,verdict,created,state='FINALIZED')=>remoteWrite(db=>db.prepare(
      'INSERT INTO review_tickets(ticket_id,code_hash,mission_id,repo,pr_number,sha,author_session,created_at,expires_at,state,verdict,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(),'hash-'+randomUUID(),mission,'o/r',1,commit,ready.author.sessionId,created,created,state,verdict,created));
    await put(ready.missionId,sha('1'),'APPROVE','2026-01-01T00:00:00.000Z');
    await put(ready.missionId,sha('2'),'REQUEST_CHANGES','2026-01-02T00:00:00.000Z');
    await put(ready.missionId,sha('3'),null,'2026-01-03T00:00:00.000Z','ABANDONED');
    await put('otra-mision',sha('4'),'APPROVE','2026-01-04T00:00:00.000Z');
    // Repetir el claim (already:true) y un claim nuevo tras liberar: la última FINALIZED de la misión.
    const again=await f.call('zana_review_claim',{ticket:req.ticket},reviewer);
    assert.deepEqual([again.already,again.previousSha,again.previousVerdict],[true,sha('2'),'REQUEST_CHANGES']);
    await idle(again.ticketId,reviewer.sessionId);
    assert.equal((await f.runtime.review.expire()).released,1);
    const fresh=await f.call('zana_review_claim',{},await f.session());
    assert.deepEqual([fresh.error,fresh.already,fresh.previousSha,fresh.previousVerdict],[undefined,undefined,sha('2'),'REQUEST_CHANGES']);
  }finally{await f.cleanup();}
});

test('R3 W4: la regla de convergencia de zana-4r compara contra previousSha y nunca rebaja BLOCKER ni CRITICAL de risk',()=>{
  const text=read('skills/zana-4r/SKILL.md');
  assert.ok(Buffer.byteLength(text)<=5800,'zana-4r pesa '+Buffer.byteLength(text)+' bytes');
  const rule=text.slice(text.indexOf('## 5. Convergencia (desde `round` 2)'),text.indexOf('## 6. Finalizar'));
  assert.match(rule,/^1\. Primero verifica que los bloqueantes de la ronda anterior quedaron resueltos/m);
  assert.match(rule,/^2\. Compara contra el commit de la review anterior: `previousSha` del claim \(con `previousVerdict`\)\. Si no viene o hay duda, trata el código como cambiado y revísalo completo\.$/m);
  assert.match(rule,/^3\. Un problema nuevo en código que \*\*no cambió\*\* desde `previousSha` baja a WARNING de seguimiento \*\*solo\*\* si no es BLOCKER ni un CRITICAL del lente risk \(seguridad, autorización de lectura o escritura, secretos, pérdida de datos\): esos bloquean siempre, en cualquier ronda\.$/m);
  assert.doesNotMatch(rule,/salvo BLOCKER real/);
});

// ---------- 9. zana_checks_status ----------

test('checks.status: si el deadline interno se agota durante la espera responde el último PENDING con partial, no UNKNOWN',async()=>{
  const SHA=sha('a');
  // Reloj de mentira: cada lectura de checks tarda `readMs` y cada espera avanza lo pedido más `lag`.
  const make=({lag=0,readMs=0,runs=[{id:1,name:'test',status:'in_progress',head_sha:SHA}]}={})=>{
    let t=0;const calls={reads:0,sleeps:[]};
    const github={checkRuns:async()=>{calls.reads++;t+=readMs;return runs;},branchHead:async()=>SHA};
    const row={check_id:'c1',mission_id:'m1',sha:SHA,workflow:'zana-checks.yml'};
    const checks=createChecks({github,config:{checksWorkflow:'zana-checks.yml',requiredChecks:[],toolDeadlineMs:45_000},
      remoteWrite:async fn=>fn(null),remoteRead:async fn=>fn({prepare:()=>({get:()=>row})}),
      missionContext:async()=>({repo:'o/r',branch:'zana/m1'}),recordActivity:()=>{},
      sleep:async ms=>{calls.sleeps.push(ms);t+=ms+lag;},now:()=>t});
    return {checks,calls};
  };
  // La primera espera se pasa del deadline: la re-consulta ya no cabe.
  const late=make({lag:60_000});
  const cut=await late.checks.status('c1',{waitSeconds:30});
  assert.deepEqual([cut.state,cut.sha,cut.runs.length,late.calls.reads,late.calls.sleeps],['PENDING',SHA,1,1,[5000]]);
  assert.deepEqual(cut.partial,['check-runs','branch-head']);
  assert.equal(cut.waitedMs,65_000);
  assert.deepEqual([cut.branchHead,cut.headMoved,cut.headMovedReason],[null,null,'branch head read exceeded the tool deadline']);
  assert.match(cut.next,/waitSeconds: 30/);
  // Sin corte la espera sigue igual: re-consulta hasta el final y no hay partial.
  const normal=make();
  const waited=await normal.checks.status('c1',{waitSeconds:12});
  assert.deepEqual([waited.state,waited.partial,normal.calls.sleeps,normal.calls.reads,waited.branchHead],['PENDING',undefined,[5000,5000,2000],4,SHA]);
  // Si ni la primera lectura cabe no hay ningún PENDING que devolver: UNKNOWN, como siempre.
  let calls=0;
  const none=createChecks({github:{checkRuns:async()=>[],branchHead:async()=>SHA},config:{checksWorkflow:'zana-checks.yml',requiredChecks:[],toolDeadlineMs:45_000},
    remoteWrite:async fn=>fn(null),remoteRead:async fn=>fn({prepare:()=>({get:()=>({check_id:'c1',mission_id:'m1',sha:SHA,workflow:'zana-checks.yml'})})}),
    missionContext:async()=>({repo:'o/r',branch:'zana/m1'}),recordActivity:()=>{},sleep:async()=>{},
    // Las dos primeras lecturas del reloj (inicio y creación del deadline) son 0; después ya pasó.
    now:()=>(++calls>2?50_000:0)});
  const unknown=await none.status('c1');
  assert.deepEqual([unknown.state,unknown.partial,unknown.next],['UNKNOWN',['check-runs','branch-head'],undefined]);
});
