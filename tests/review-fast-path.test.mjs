// Vía rápida de la revisión: finalize con lentes en la misma llamada, claim idempotente y sin
// falsos errores, tickets que se destraban solos (claim ocioso y recordatorios) y la skill zana-4r.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {remoteFixture,readDiff,sha,REVIEWER_LOGIN} from './helpers/remote-fixture.mjs';
import {remoteRead,remoteWrite,transact,readState} from '../src/store.mjs';
import {queueEvent,REVIEW_EVENT,REVIEW_DONE_EVENT} from '../src/mcp-events.mjs';
import {createReview,CLAIM_PROCEDURE,claimProcedure,MAX_REMINDERS,REMIND_KEY,LENSES} from '../src/remote-review.mjs';
import {remoteConfig} from '../src/remote-config.mjs';

const SECRET='whsec_'+Buffer.alloc(32,5).toString('base64');
const HOOK='https://hooks.chatgpt.test.openai.com/fast-path';
const NEW='abre una conversación nueva dedicada solo a revisar y reclama allí';
const lens=(name,findings=[])=>({lens:name,findings,evidence:['revisado '+name]});
const four=()=>LENSES.map(l=>lens(l));
const finding=(extra={})=>({severity:'CRITICAL',location:'src/a.mjs:3',evidence:'falla el caso vacío',origin:'INTRODUCED',...extra});
const tickets=()=>remoteRead(db=>db.prepare('SELECT * FROM review_tickets ORDER BY rowid').all());
const receipts=id=>remoteRead(db=>db.prepare('SELECT lens_id FROM review_receipts WHERE review_id=? ORDER BY lens_id').all(id).map(r=>r.lens_id));
const counter=id=>remoteRead(db=>db.prepare('SELECT value FROM metadata WHERE key=?').get(REMIND_KEY+id)?.value??null);
const ago=minutes=>new Date(Date.now()-minutes*60_000).toISOString();
// El ticket y la sesión revisora dejan de dar señales de vida hace `minutes` minutos.
const idle=(id,sessionId,minutes=30)=>remoteWrite(db=>{
  db.prepare('UPDATE review_tickets SET updated_at=? WHERE ticket_id=?').run(ago(minutes),id);
  db.prepare('UPDATE remote_sessions SET last_seen_at=? WHERE session_id=?').run(ago(minutes),sessionId);
});
function webhook(){
  const posts=[];
  const eventPost=async(url,headers,body)=>{
    const msg=JSON.parse(body);posts.push(msg);
    return {status:200,body:JSON.stringify(msg.type==='verification'?{challenge:msg.challenge}:{})};
  };
  return {posts,options:{runtimeOptions:{eventPost}},named:name=>posts.filter(p=>p.name===name)};
}
const subscribe=(f,clientId,name)=>f.runtime.events.subscribe({clientId,host:'zana-chatgpt'},
  {name,arguments:{host:'zana-chatgpt'},delivery:{mode:'webhook',url:HOOK+'/'+name,secret:SECRET}});
// Autora lista, ticket pedido y reclamado por una sesión revisora nueva.
async function claimed(f){
  const ready=await f.authorReady();
  const req=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
  assert.equal(req.error,undefined,req.error);
  const reviewer=await f.session();
  const claim=await f.call('zana_review_claim',{ticket:req.ticket},reviewer);
  assert.equal(claim.error,undefined,claim.error);
  return {ready,req,reviewer,claim,id:claim.ticketId};
}

test('finalize con los 4 lentes en la misma llamada publica la review; repetirlo no duplica',async()=>{
  const f=await remoteFixture();
  try{
    const {req,reviewer,claim,id}=await claimed(f);
    assert.equal(claim.round,1);
    // procedure: el procedimiento más el plazo de liberación por inactividad (30 min por defecto).
    assert.equal(claim.procedure,claimProcedure(30));
    assert.ok(claim.procedure.startsWith(CLAIM_PROCEDURE)&&/Si pasan 30 min sin llamar tools de revisión/.test(claim.procedure));
    assert.ok(CLAIM_PROCEDURE.length<=600&&/zana_review_diff/.test(CLAIM_PROCEDURE)&&/UNA llamada zana_review_finalize/.test(CLAIM_PROCEDURE));
    assert.deepEqual([claim.skill,claim.skills,claim.instructions,claim.already],['zana-4r',undefined,undefined,undefined]);
    await readDiff(f.call,req.ticket,reviewer);
    await remoteWrite(db=>db.prepare('INSERT INTO metadata(key,value) VALUES(?,?)').run(REMIND_KEY+id,'3'));
    const done=await f.call('zana_review_finalize',{ticket:req.ticket,execution:'SEQUENTIAL_SAME_CONVERSATION',lenses:four()},reviewer);
    assert.deepEqual([done.state,done.published,done.event,done.originDowngraded],['FINALIZED',true,'APPROVE',undefined]);
    assert.deepEqual(Object.keys(done.lensHashes),[...LENSES]);
    assert.deepEqual(await receipts(id),[...LENSES].sort());
    assert.equal(await counter(id),null,'el contador de avisos no sobrevive al ticket finalizado');
    const reviews=Object.values(f.api.state.reviews)[0];
    assert.equal(reviews.length,1);
    assert.equal(reviews[0].user.login,REVIEWER_LOGIN);
    // Idempotencia de siempre: la misma llamada (con lenses) devuelve la review ya publicada.
    const again=await f.call('zana_review_finalize',{ticket:req.ticket,execution:'SEQUENTIAL_SAME_CONVERSATION',lenses:four()},reviewer);
    assert.deepEqual([again.state,again.published,again.githubReviewId],['FINALIZED',true,done.githubReviewId]);
    assert.equal(Object.values(f.api.state.reviews)[0].length,1);
  }finally{await f.cleanup();}
});

test('finalize: lentes parciales más un submit previo; reenviar el mismo lente no duplica y uno distinto se rechaza',async()=>{
  const f=await remoteFixture();
  try{
    const {req,reviewer,id}=await claimed(f);
    await readDiff(f.call,req.ticket,reviewer);
    const first=await f.call('zana_review_lens_submit',{ticket:req.ticket,...lens('risk')},reviewer);
    assert.deepEqual(first.remaining,['readability','reliability','resilience']);
    const rest=['readability','reliability','resilience'].map(l=>lens(l));
    // Un lente ya enviado no se cambia desde finalize, y la llamada rechazada no guarda nada.
    const changed=await f.call('zana_review_finalize',{ticket:req.ticket,execution:'PARALLEL_SUBAGENTS',
      lenses:[lens('risk',[finding()]),...rest]},reviewer);
    assert.match(changed.error,/^LENS_ALREADY_SUBMITTED: lens risk ya se envió con otro contenido/);
    assert.deepEqual(await receipts(id),['risk']);
    // El mismo lente otra vez (reintento) vale; un PREEXISTING sin prueba se rebaja y bloquea.
    const done=await f.call('zana_review_finalize',{ticket:req.ticket,execution:'PARALLEL_SUBAGENTS',
      lenses:[lens('risk'),lens('readability'),lens('reliability',[finding({origin:'PREEXISTING'})]),lens('resilience')]},reviewer);
    assert.deepEqual([done.state,done.event],['FINALIZED','REQUEST_CHANGES']);
    assert.deepEqual(done.originDowngraded,{reliability:[0]});
    assert.equal(done.lensHashes.risk,first.hash);
    assert.deepEqual(await receipts(id),[...LENSES].sort());
  }finally{await f.cleanup();}
});

test('finalize: LENSES_INCOMPLETE dice qué falta, lenses inválidos y diff sin leer no guardan nada',async()=>{
  const f=await remoteFixture();
  try{
    f.api.state.diffText='diff --git a/a.txt b/a.txt\n+uno\ndiff --git a/b.txt b/b.txt\n+dos\n';
    const {ready,req,reviewer,id}=await claimed(f);
    const fin=(lenses,s=reviewer)=>f.call('zana_review_finalize',{ticket:req.ticket,execution:'PARALLEL_SUBAGENTS',...(lenses===undefined?{}:{lenses})},s);
    // Sin leer el diff: los 4 lentes llegan completos pero no se guardan.
    assert.match((await fin(four())).error,/^DIFF_NOT_FULLY_READ: unread diff pages: 0, 1; léelas con zana_review_diff y repite esta llamada/);
    assert.deepEqual(await receipts(id),[]);
    // Varias páginas en una llamada.
    const read=await f.call('zana_review_diff',{ticket:req.ticket,pages:[0,1,1]},reviewer);
    assert.deepEqual([read.pages.map(p=>p.page),read.pages.map(p=>p.path),read.deferred,read.unread],[[0,1],['a.txt','b.txt'],[],[]]);
    assert.equal(read.page,undefined);
    // Faltan lentes entre lo enviado antes y lo de ahora.
    assert.match((await fin(undefined)).error,/^LENSES_INCOMPLETE: faltan risk, readability, reliability, resilience; envíalos en lenses$/);
    await f.call('zana_review_lens_submit',{ticket:req.ticket,...lens('readability')},reviewer);
    assert.match((await fin([lens('risk')])).error,/^LENSES_INCOMPLETE: faltan reliability, resilience; envíalos en lenses$/);
    assert.deepEqual(await receipts(id),['readability'],'una llamada incompleta no guarda sus lentes');
    // Forma de lenses y reglas de cada lente (las de zana_review_lens_submit).
    for(const bad of ['risk',[...four(),lens('risk')],[lens('risk'),lens('risk')]])
      assert.match((await fin(bad)).error,/^INVALID_LENSES: lenses es una lista de hasta 4 lentes distintos/);
    assert.match((await fin([null])).error,/^INVALID_LENS/);
    assert.match((await fin([lens('risk',[finding({location:'sin-linea'})])])).error,/^MISSING_LOCATION/);
    assert.match((await fin([{lens:'risk',findings:[],evidence:[]}])).error,/^MISSING_EVIDENCE/);
    // Otra sesión no agrega lentes a un ticket ajeno.
    assert.match((await fin(four(),ready.author)).error,/^NOT_REVIEWER/);
    assert.deepEqual(await receipts(id),['readability']);
    // STALE_SHA se mantiene: con los lentes completos, si el head cambió no se publica nada.
    f.api.state.push(ready.branch,sha('b'));
    const stale=await fin([lens('risk'),lens('reliability'),lens('resilience')]);
    assert.deepEqual([stale.state,stale.published],['STALE_SHA',false]);
    assert.match((await fin(four())).error,/^TICKET_NOT_CLAIMED: ticket is STALE_SHA; /);
  }finally{await f.cleanup();}
});

test('zana_review_diff con pages: entrega en orden lo que cabe en el tope de bytes y difiere el resto',async()=>{
  const f=await remoteFixture();
  try{
    const big=n=>'diff --git a/f'+n+'.txt b/f'+n+'.txt\n+'+String(n).repeat(35_000)+'\n';
    f.api.state.diffText=big(1)+big(2)+big(3);
    const {req,reviewer}=await claimed(f);
    const diff=args=>f.call('zana_review_diff',{ticket:req.ticket,...args},reviewer);
    const first=await diff({pages:[2,0,1]});
    assert.deepEqual([first.pages.map(p=>p.page),first.deferred,first.unread],[[2],[0,1],[0,1]]);
    assert.equal(first.pages[0].text.length>35_000,true);
    const single=await diff({page:0});
    assert.deepEqual([single.page,single.path,single.pages,single.unread],[0,'f1.txt',undefined,[1]]);
    for(const bad of [{},{page:0,pages:[1]},{pages:[]},{pages:'0'},{pages:[-1]},{pages:[0.5]},{pages:Array(51).fill(0)}])
      assert.match((await diff(bad)).error,/^INVALID_PAGE: page must be an integer >= 0; o pages/,JSON.stringify(bad));
    assert.match((await diff({pages:[1,3]})).error,/^INVALID_PAGE: page 3 does not exist \(total 3\)/);
    assert.deepEqual((await diff({pages:[1]})).unread,[]);
  }finally{await f.cleanup();}
});

test('claim repetido de la misma sesión es idempotente (código, id o sin argumentos); otra sesión sigue rechazada',async()=>{
  const f=await remoteFixture();
  try{
    const {ready,req,reviewer,id}=await claimed(f);
    await readDiff(f.call,req.ticket,reviewer);
    await f.call('zana_review_lens_submit',{ticket:req.ticket,...lens('risk')},reviewer);
    const before=(await tickets())[0];
    for(const args of [{ticket:req.ticket},{ticket:id},{}]){
      const again=await f.call('zana_review_claim',args,reviewer);
      assert.deepEqual([again.error,again.state,again.already,again.ticketId,again.round],[undefined,'CLAIMED',true,id,1],JSON.stringify(args));
      assert.deepEqual(again.progress,{unread:[],submitted:['risk']});
      assert.equal(again.procedure,claimProcedure(30));
    }
    const after=(await tickets())[0];
    assert.deepEqual([after.state,after.reviewer_session,after.claimed_at],['CLAIMED',reviewer.sessionId,before.claimed_at]);
    assert.equal((await readState()).reviewCount,1);
    // Los demás rechazos siguen siendo errores y terminan diciendo qué hacer.
    const other=await f.session();
    assert.match((await f.call('zana_review_claim',{ticket:req.ticket},other)).error,
      /^TICKET_ALREADY_CLAIMED: ticket already used \(CLAIMED\): .*llama zana_review_claim sin argumentos para tomar el ticket vigente de la cuenta, o termina$/);
    assert.equal((await f.call('zana_review_claim',{},other)).claimed,false);
    const second=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    assert.equal(second.error,undefined,second.error);
    assert.match((await f.call('zana_review_claim',{ticket:second.ticket},ready.author)).error,new RegExp('^AUTHOR_SESSION: .*; '+NEW+'$'));
    const writer=await f.session();
    assert.equal((await f.call('zana_memory_save',{missionId:ready.missionId,kind:'decision',topic:'t',body:'una nota de la misión'},writer)).error,undefined);
    assert.match((await f.call('zana_review_claim',{ticket:second.ticket},writer)).error,new RegExp('^SESSION_WROTE(_ELSEWHERE)?: .*; '+NEW+'$'));
    // El primer ticket quedó reemplazado: su revisora ya no lo retoma como claim propio.
    assert.match((await f.call('zana_review_claim',{ticket:req.ticket},reviewer)).error,/^TICKET_ALREADY_CLAIMED: ticket already used \((ABANDONED|STALE_SHA)\)/);
  }finally{await f.cleanup();}
});

test('claim: sin nada pendiente responde claimed:false sin error; SESSION_PREDATES_TICKET y TICKET_EXPIRED dicen qué hacer',async()=>{
  const f=await remoteFixture();
  try{
    const early=await f.session();
    const nothing={claimed:false,reason:'NO_PENDING_REVIEW',hint:'no hay tickets abiertos; termina sin inventar trabajo'};
    const none=await f.runtime.dispatch('zana_review_claim',{},early);
    assert.equal(none.isError,undefined);
    assert.deepEqual(none.structuredContent,nothing);
    const ready=await f.authorReady();
    assert.deepEqual(await f.call('zana_review_claim',{},ready.author),nothing);
    const req=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    assert.match((await f.call('zana_review_claim',{ticket:req.ticket},early)).error,new RegExp('^SESSION_PREDATES_TICKET: .*; '+NEW+'$'));
    // Un fallo al leer los checks no revienta un claim que ya quedó grabado.
    const reviewer=await f.session();
    f.api.state.failNext={status:500,message:'boom'};
    const claim=await f.call('zana_review_claim',{},reviewer);
    assert.deepEqual([claim.error,claim.state,claim.checks.state],[undefined,'CLAIMED','UNKNOWN']);
    assert.match(claim.checks.error,/500|boom/);
    assert.equal((await f.call('zana_review_claim',{},reviewer)).checks.state,'SUCCESS');
    // Ticket vencido con los recordatorios agotados.
    await remoteWrite(db=>{
      db.prepare("UPDATE review_tickets SET state='OPEN',reviewer_session=NULL,claimed_at=NULL,expires_at=?").run(ago(1));
      db.prepare('INSERT INTO metadata(key,value) VALUES(?,?)').run(REMIND_KEY+claim.ticketId,String(MAX_REMINDERS));
    });
    assert.match((await f.call('zana_review_claim',{ticket:req.ticket},await f.session())).error,
      /^TICKET_EXPIRED: ticket expired; pide a la sesión autora un ticket nuevo con zana_review_request$/);
    assert.equal(await counter(claim.ticketId),null,'al vencer se borra su contador');
  }finally{await f.cleanup();}
});

test('ticket CLAIMED ocioso vuelve a OPEN, se re-encola el aviso y otra sesión revisora lo reclama y finaliza',async()=>{
  const hook=webhook(),f=await remoteFixture(hook.options);
  try{
    const ready=await f.authorReady();
    await subscribe(f,ready.author.clientId,REVIEW_EVENT);
    await subscribe(f,ready.author.clientId,REVIEW_DONE_EVENT);
    const req=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    const first=await f.session();
    const claim=await f.call('zana_review_claim',{ticket:req.ticket},first),id=claim.ticketId;
    await readDiff(f.call,req.ticket,first);
    await f.call('zana_review_lens_submit',{ticket:req.ticket,...lens('risk',[finding({severity:'WARNING'})])},first);
    const expiresAt=(await tickets())[0].expires_at;
    // Con actividad reciente (la del ticket o la de la sesión) no se libera.
    assert.deepEqual(await f.runtime.review.expire(),{expired:0,queued:0,released:0,reminded:0});
    await remoteWrite(db=>db.prepare('UPDATE review_tickets SET updated_at=? WHERE ticket_id=?').run(ago(30),id));
    assert.equal((await f.runtime.review.expire()).released,0,'la sesión sigue llamando otras tools');
    // La propia llamada de la revisora cuenta como actividad antes del barrido perezoso.
    await idle(id,first.sessionId);
    assert.equal((await f.call('zana_review_diff',{ticket:req.ticket,page:0},first)).error,undefined);
    assert.equal((await tickets())[0].state,'CLAIMED');
    assert.ok((await tickets())[0].updated_at>ago(1));
    // La conversación revisora murió: 30 minutos sin señales.
    await idle(id,first.sessionId);
    assert.deepEqual(await f.runtime.review.expire(),{expired:0,queued:1,released:1,reminded:0});
    const open=(await tickets())[0];
    assert.deepEqual([open.state,open.expires_at],['OPEN',expiresAt]);
    // El último claim queda anotado: la sesión liberada sigue en solo lectura sobre la misión.
    assert.equal(open.reviewer_session,first.sessionId);
    assert.match((await f.call('zana_memory_save',{missionId:ready.missionId,kind:'decision',topic:'t',body:'nota de una revisora liberada'},first)).error,/^REVIEWER_READ_ONLY/);
    assert.deepEqual(await receipts(id),[],'los lentes de ese claim se borran');
    assert.equal(await remoteRead(db=>db.prepare('SELECT COUNT(*) n FROM review_diff_pages WHERE ticket_id=? AND read_at IS NOT NULL').get(id).n),0);
    assert.equal(await counter(id),'1');
    assert.equal((await readState()).reviewCount,1,'no consume ronda');
    const audit=await remoteRead(db=>db.prepare("SELECT session_id,outcome,category,detail FROM remote_audit WHERE tool='remote-ticket-release'").all());
    assert.deepEqual(audit.map(a=>[a.session_id,a.outcome,a.category]),[[first.sessionId,'RELEASED','review']]);
    assert.equal(JSON.parse(audit[0].detail).reminder,1);
    await f.runtime.events.flush();
    const ready2=hook.named(REVIEW_EVENT);
    assert.deepEqual(ready2.map(p=>p.data),[{ticketId:id},{ticketId:id}]);
    assert.notEqual(ready2[0].eventId,ready2[1].eventId);
    assert.equal(hook.named(REVIEW_DONE_EVENT).length,0);
    // La sesión vieja ya no tiene el ticket: el error dice cómo retomarlo.
    assert.match((await f.call('zana_review_finalize',{ticket:req.ticket,execution:'PARALLEL_SUBAGENTS',lenses:four()},first)).error,
      /^TICKET_NOT_CLAIMED: ticket is OPEN; si está OPEN el claim se liberó por inactividad: llama zana_review_claim otra vez/);
    assert.match((await f.call('zana_review_lens_submit',{ticket:req.ticket,...lens('risk')},first)).error,/^TICKET_NOT_CLAIMED: ticket is OPEN/);
    assert.match((await f.call('zana_review_diff',{ticket:req.ticket,page:0},first)).error,/^TICKET_NOT_CLAIMED: ticket is OPEN/);
    // Otra sesión revisora (la que despertó con el aviso) lo reclama sin código y termina.
    const second=await f.session('zana-chatgpt',ready.author.clientId);
    const again=await f.call('zana_review_claim',{},second);
    assert.deepEqual([again.error,again.state,again.ticketId,again.already,again.round],[undefined,'CLAIMED',id,undefined,1]);
    assert.equal((await tickets())[0].reviewer_session,second.sessionId);
    assert.match((await f.call('zana_review_diff',{ticket:id,page:0},first)).error,/^NOT_REVIEWER/);
    await readDiff(f.call,id,second);
    const done=await f.call('zana_review_finalize',{ticket:id,execution:'SEQUENTIAL_SAME_CONVERSATION',lenses:four()},second);
    assert.deepEqual([done.state,done.event],['FINALIZED','APPROVE']);
    assert.equal(Object.values(f.api.state.reviews)[0].length,1);
  }finally{await f.cleanup();}
});

test('un claim ocioso NO se libera con lente bloqueante, avisos agotados, misión inactiva o la liberación desactivada',async()=>{
  for(const why of ['blocking','exhausted','inactive','disabled']){
    const f=await remoteFixture(why==='disabled'?{envExtra:{ZANA_REVIEW_CLAIM_IDLE_MINUTES:'0'}}:{});
    try{
      const {req,reviewer,id}=await claimed(f);
      if(why==='blocking')await f.call('zana_review_lens_submit',{ticket:req.ticket,...lens('risk',[finding()])},reviewer);
      if(why==='exhausted')await remoteWrite(db=>db.prepare('INSERT INTO metadata(key,value) VALUES(?,?)').run(REMIND_KEY+id,String(MAX_REMINDERS)));
      if(why==='inactive')await remoteWrite(db=>db.prepare("UPDATE active_mission SET lifecycle='CANCELLED' WHERE slot=1").run());
      await idle(id,reviewer.sessionId);
      assert.deepEqual(await f.runtime.review.expire(),{expired:0,queued:0,released:0,reminded:0},why);
      const t=(await tickets())[0];
      assert.deepEqual([t.state,t.reviewer_session],['CLAIMED',reviewer.sessionId],why);
      // El camino de siempre sigue ahí: vencido el claim, ABANDONED (y un lente bloqueante sigue contando).
      await remoteWrite(db=>db.prepare('UPDATE review_tickets SET claimed_at=? WHERE ticket_id=?').run(ago(60*24),id));
      assert.equal((await f.runtime.review.expire()).expired,1,why);
      assert.equal((await tickets())[0].state,'ABANDONED',why);
      if(why==='blocking')assert.deepEqual(await receipts(id),['risk']);
    }finally{await f.cleanup();}
  }
});

test('ticket OPEN sin reclamar: 16 recordatorios con aviso nuevo y después EXPIRED con el aviso al autor',async()=>{
  const hook=webhook(),f=await remoteFixture({...hook.options,envExtra:{ZANA_REVIEW_REMIND_MINUTES:'7'}});
  try{
    const ready=await f.authorReady();
    await subscribe(f,ready.author.clientId,REVIEW_EVENT);
    await subscribe(f,ready.author.clientId,REVIEW_DONE_EVENT);
    const req=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    const id=(await tickets())[0].ticket_id;
    const due=()=>remoteWrite(db=>db.prepare('UPDATE review_tickets SET expires_at=? WHERE ticket_id=?').run(ago(1),id));
    for(let n=1;n<=MAX_REMINDERS;n++){
      await due();
      assert.deepEqual(await f.runtime.review.expire(),{expired:0,queued:1,released:0,reminded:1},'recordatorio '+n);
      const t=(await tickets())[0],left=Date.parse(t.expires_at)-Date.now();
      assert.equal(t.state,'OPEN');
      assert.ok(left>6*60_000&&left<=7*60_000,'se extiende ZANA_REVIEW_REMIND_MINUTES');
      assert.equal(await counter(id),String(n));
    }
    await f.runtime.events.flush();
    const sent=hook.named(REVIEW_EVENT);
    assert.equal(sent.length,1+MAX_REMINDERS);
    assert.equal(new Set(sent.map(p=>p.eventId)).size,1+MAX_REMINDERS,'cada recordatorio es un aviso distinto');
    assert.ok(sent.every(p=>JSON.stringify(p.data)===JSON.stringify({ticketId:id})));
    assert.equal(hook.named(REVIEW_DONE_EVENT).length,0);
    // Un fallo de la cola no deshace la extensión; sin eventos (events=null) el barrido igual extiende.
    await remoteWrite(db=>db.prepare('UPDATE metadata SET value=? WHERE key=?').run('14',REMIND_KEY+id));
    await due();
    const queue=f.runtime.events.queue,log=console.error,errors=[];
    f.runtime.events.queue=()=>{throw Object.assign(new Error('QUEUE_TEST'),{code:'QUEUE_TEST'});};
    console.error=(...args)=>errors.push(args.join(' '));
    try{assert.deepEqual(await f.runtime.review.expire(),{expired:0,queued:0,released:0,reminded:1});}
    finally{f.runtime.events.queue=queue;console.error=log;}
    assert.deepEqual(errors,['REVIEW_REMIND_EVENT_QUEUE_FAILED QUEUE_TEST '+id]);
    await due();
    const bare=createReview({config:{claimTtlMinutes:240,reviewClaimIdleMinutes:20,reviewRemindMinutes:7},remoteWrite,remoteRead,transact});
    assert.deepEqual(await bare.expire(),{expired:0,queued:0,released:0,reminded:1});
    assert.equal(await counter(id),String(MAX_REMINDERS));
    // Agotados: EXPIRED con el comportamiento de siempre (aviso al autor, ronda devuelta).
    await due();
    assert.deepEqual(await f.runtime.review.expire(),{expired:1,queued:1,released:0,reminded:0});
    assert.equal((await tickets())[0].state,'EXPIRED');
    assert.equal(await counter(id),null);
    await f.runtime.events.flush();
    assert.deepEqual(hook.named(REVIEW_DONE_EVENT).map(p=>p.data),[{ticketId:id,verdict:'EXPIRED'}]);
    assert.match((await f.call('zana_review_claim',{ticket:req.ticket},await f.session())).error,/^TICKET_EXPIRED/);
    const next=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    assert.equal(next.error,undefined,next.error);
  }finally{await f.cleanup();}
});

test('recordatorio perezoso: un OPEN vencido se reclama igual; con la misión inactiva vence de inmediato',async()=>{
  const f=await remoteFixture();
  try{
    const ready=await f.authorReady();
    const req=await f.call('zana_review_request',{missionId:ready.missionId},ready.author);
    const id=(await tickets())[0].ticket_id;
    await remoteWrite(db=>db.prepare('UPDATE review_tickets SET expires_at=? WHERE ticket_id=?').run(ago(1),id));
    const claim=await f.call('zana_review_claim',{ticket:req.ticket},await f.session());
    assert.deepEqual([claim.error,claim.state],[undefined,'CLAIMED']);
    assert.equal(await counter(id),'1');
    await remoteWrite(db=>{
      db.prepare("UPDATE review_tickets SET state='OPEN',reviewer_session=NULL,claimed_at=NULL,expires_at=? WHERE ticket_id=?").run(ago(1),id);
      db.prepare("UPDATE active_mission SET lifecycle='CANCELLED' WHERE slot=1").run();
    });
    assert.deepEqual(await f.runtime.review.expire(),{expired:1,queued:0,released:0,reminded:0});
    assert.equal((await tickets())[0].state,'EXPIRED');
  }finally{await f.cleanup();}
});

test('queueEvent: reminder cambia el id del aviso y sin reminder el id no cambia',async()=>{
  const hook=webhook(),f=await remoteFixture(hook.options);
  try{
    const clientId='zc_test',ticketId=randomUUID();
    const out=()=>remoteRead(db=>db.prepare("SELECT value FROM metadata WHERE key LIKE 'zana:evout:%'").all().map(r=>JSON.parse(r.value)));
    const queue=extra=>remoteWrite(db=>queueEvent(db,{clientId,ticketId,...extra}));
    // Sin suscripción el aviso queda guardado una sola vez: un recordatorio no apila otro.
    assert.equal(await queue({reminder:1}),0);
    assert.equal((await out()).length,1,'un recordatorio sin aviso previo se guarda');
    assert.equal(await queue({reminder:2}),0);
    assert.equal(await queue({}),0);
    assert.equal(await queue({reminder:3}),0);
    assert.equal((await out()).filter(d=>d.ticketId===ticketId).length,2,'el aviso original y un solo recordatorio guardado');
    const sub=await subscribe(f,clientId,REVIEW_EVENT);
    const other=randomUUID(),ids=async()=>(await out()).filter(d=>d.ticketId===other&&d.subId===sub.id).map(d=>d.id);
    const push=extra=>remoteWrite(db=>queueEvent(db,{clientId,ticketId:other,...extra}));
    assert.equal(await push({}),1);
    const legacy='evt_'+createHash('sha256').update(sub.id+':'+other).digest('hex').slice(0,32);
    assert.deepEqual(await ids(),[legacy],'sin reminder el id es el de siempre');
    assert.equal(await push({}),0,'el mismo aviso se deduplica');
    assert.equal(await push({reminder:1}),1);
    assert.equal(await push({reminder:1}),0,'el mismo recordatorio se deduplica');
    assert.equal(await push({reminder:2}),1);
    const all=await ids();
    assert.equal(new Set(all).size,3);
    assert.ok(all.includes(legacy));
    for(const bad of [0,-1,1.5,'2',Number.MAX_SAFE_INTEGER+1])
      await assert.rejects(push({reminder:bad}),/INVALID_EVENT_POINTER: reminder debe ser un entero >= 1/,String(bad));
  }finally{await f.cleanup();}
});

test('ZANA_REVIEW_CLAIM_IDLE_MINUTES y ZANA_REVIEW_REMIND_MINUTES: valores por defecto y validación',()=>{
  const base={ZANA_GITHUB_REPOS:'o/r'};
  const config=remoteConfig(base);
  assert.deepEqual([config.reviewClaimIdleMinutes,config.reviewRemindMinutes],[30,15]);
  const set=remoteConfig({...base,ZANA_REVIEW_CLAIM_IDLE_MINUTES:'0',ZANA_REVIEW_REMIND_MINUTES:'240'});
  assert.deepEqual([set.reviewClaimIdleMinutes,set.reviewRemindMinutes],[0,240]);
  assert.equal(remoteConfig({...base,ZANA_REVIEW_CLAIM_IDLE_MINUTES:'240',ZANA_REVIEW_REMIND_MINUTES:'1'}).reviewRemindMinutes,1);
  for(const bad of ['-1','241','1.5','x'])
    assert.throws(()=>remoteConfig({...base,ZANA_REVIEW_CLAIM_IDLE_MINUTES:bad}),/ZANA_REVIEW_CLAIM_IDLE_MINUTES must be an integer 0-240/,bad);
  for(const bad of ['0','241','2.5','x'])
    assert.throws(()=>remoteConfig({...base,ZANA_REVIEW_REMIND_MINUTES:bad}),/ZANA_REVIEW_REMIND_MINUTES must be an integer 1-240/,bad);
});

test('skill zana-4r: una sola carga, 4 listas de chequeo, convergencia y UNA llamada finalize con lenses',()=>{
  const text=readFileSync(new URL('../skills/zana-4r/SKILL.md',import.meta.url),'utf8');
  assert.ok(Buffer.byteLength(text)<=5800,'zana-4r pesa '+Buffer.byteLength(text)+' bytes');
  for(const l of LENSES)assert.match(text,new RegExp('^- \\*\\*'+l+'\\*\\*: ','m'),l);
  assert.match(text,/Esta skill basta; `review-discipline` y `review-<lente>` son detalle opcional/);
  assert.match(text,/`zana_review_claim` es tu primera tool/);
  assert.match(text,/`claimed:false`: no hay nada, termina sin inventar trabajo/);
  assert.match(text,/tarea dedicada \*\*solo a revisar\*\*/);
  assert.match(text,/Solo bloquean los BLOCKER\/CRITICAL que no son `PREEXISTING`/);
  assert.match(text,/\*\*no vale para archivos que el PR toca\*\*/);
  assert.match(text,/\*\*Verde no es cobertura\*\*/);
  // Regla de convergencia.
  assert.match(text,/## 5\. Convergencia \(desde `round` 2\)/);
  assert.match(text,/Primero verifica que los bloqueantes de la ronda anterior quedaron resueltos: están en las reviews del PR/);
  assert.match(text,/Compara contra el commit de la review anterior: `previousSha` del claim[^.]*\. Si no viene o hay duda, trata el código como cambiado y revísalo completo/);
  assert.match(text,/código que \*\*no cambió\*\* desde `previousSha` baja a WARNING de seguimiento \*\*solo\*\* si no es BLOCKER ni un CRITICAL del lente risk \(seguridad, autorización de lectura o escritura, secretos, pérdida de datos\): esos bloquean siempre, en cualquier ronda/);
  // El ejemplo de la única llamada es JSON válido con los 4 lentes.
  const example=JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)[1]);
  assert.deepEqual(example.lenses.map(l=>l.lens),[...LENSES]);
  assert.deepEqual(Object.keys(example),['ticket','execution','lenses']);
  assert.match(text,/No corrijas código\. No inventes evidencia\./);
  assert.match(text,/tu ticket ya no es el vigente: \*\*no reintentes\*\*/);
  assert.doesNotMatch(text,/zana_review_lens_submit|zana_skill_load/);
});
