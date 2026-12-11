// Avisos que no se pierden: tope 16 con reemplazo, TTL de 30 días con renovación
// deslizante, vencimiento blando (gracia), 410 y avisos guardados sin destinatario.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {REVIEW_EVENT,REVIEW_DONE_EVENT,PROJECT_MILESTONE_EVENT,PROJECT_DELIVERY_EVENT,subscribeEvent,unsubscribeEvent,
  queueEvent,flushEvents,eventStatus,missingEvents,dropClientEvents} from '../src/mcp-events.mjs';
import {remoteFixture} from './helpers/remote-fixture.mjs';
import {remoteRead,remoteWrite} from '../src/store.mjs';
import {createHttpServer} from '../src/http.mjs';

const DAY=86_400_000,T0=Date.parse('2026-12-01T12:00:00Z');
const SECRET='whsec_'+Buffer.alloc(32,5).toString('base64'),HOOK='https://hooks.chatgpt.test.openai.com/cb/';
const me={clientId:'zc_one',host:'zana-chatgpt'},other={clientId:'zc_two',host:'zana-chatgpt'};
const ALL=[REVIEW_EVENT,REVIEW_DONE_EVENT,PROJECT_MILESTONE_EVENT,PROJECT_DELIVERY_EVENT];
const ticket=n=>String(n).padStart(8,'0')+'-1111-4111-8111-111111111111';
const iso=ms=>new Date(ms).toISOString();
function setup(){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  // Anfitrión de mentira: devuelve el desafío; cada callback responde el estado que se le fije (200 por omisión).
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
  const flush=async(now=T0)=>{for(let total=0;;){const n=await flushEvents({rw,post,now:()=>now,limit:20});total+=n;if(n<20)return total;}};
  const stored=prefix=>db.prepare('SELECT value FROM metadata WHERE key LIKE ?').all('zana:'+prefix+':%').map(r=>JSON.parse(r.value));
  const putRow=(prefix,row)=>db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES(?,?)').run('zana:'+prefix+':'+row.id,JSON.stringify(row));
  const queue=(n,extra={})=>queueEvent(db,{clientId:me.clientId,ticketId:ticket(n),now:T0,...extra});
  return {db,posts,status,subscribe,unsubscribe,flush,stored,putRow,queue};
}

test('tope 16: la suscripción nueva reemplaza a la más antigua del mismo nombre, o del cliente, en vez de fallar',async()=>{
  const t=setup();
  try{
    // done0 y done1 nacen en el mismo instante: el desempate es determinista.
    for(let i=0;i<15;i++)await t.subscribe('done'+i,{name:REVIEW_DONE_EVENT,now:T0+Math.max(i,1)});
    await t.subscribe('ready0',{now:T0+20});
    assert.equal(eventStatus(t.db,{now:T0+20}).subscriptions,16);
    assert.equal(t.queue(1,{now:T0+21}),1);
    assert.equal(queueEvent(t.db,{clientId:me.clientId,ticketId:ticket(2),name:REVIEW_DONE_EVENT,data:{verdict:'APPROVE'},now:T0+21}),15);
    // La 17: hay una del mismo nombre, se reemplaza esa y sus avisos pasan a la nueva.
    assert.match((await t.subscribe('ready1',{now:T0+30})).id,/^sub_[0-9a-f]{32}$/);
    let subs=t.stored('evsub');
    assert.equal(subs.length,16);
    assert.ok(!subs.some(s=>s.url===HOOK+'ready0')&&subs.some(s=>s.url===HOOK+'ready1'));
    assert.equal(subs.filter(s=>s.name===REVIEW_DONE_EVENT).length,15,'no toca las de otro nombre');
    // Sin ninguna del mismo nombre: sale la más antigua del cliente.
    await t.subscribe('hito0',{name:PROJECT_MILESTONE_EVENT,now:T0+40});
    subs=t.stored('evsub');
    assert.equal(subs.length,16);
    assert.equal(['done0','done1'].filter(p=>subs.some(s=>s.url===HOOK+p)).length,1,'se fue una de las dos más antiguas');
    assert.ok(subs.some(s=>s.url===HOOK+'done2'));
    assert.equal(eventStatus(t.db,{now:T0+40}).failed,1,'su aviso se cierra: las otras 14 ya tienen copia');
    // Renovar una que ya existe con el tope lleno no reemplaza a nadie.
    await t.subscribe('ready1',{now:T0+50});
    assert.equal(t.stored('evsub').filter(s=>s.name===REVIEW_DONE_EVENT).length,14);
    assert.equal(t.stored('evsub').length,16);
    await t.flush(T0+60);
    assert.deepEqual(t.posts.filter(p=>p.body.name===REVIEW_EVENT).map(p=>[p.url,p.body.data.ticketId]),[[HOOK+'ready1',ticket(1)]],
      'el aviso pendiente de la reemplazada sale por la nueva');
    assert.equal(t.posts.filter(p=>p.body.name===REVIEW_DONE_EVENT).length,14);
    // El tope es por cliente.
    await t.subscribe('otro',{identity:other,now:T0+70});
    assert.equal(t.stored('evsub').length,17);
  }finally{t.db.close();}
});

test('TTL hasta 30 días, renovación deslizante con cada entrega aceptada y entrega en gracia',async()=>{
  const t=setup();
  try{
    assert.equal((await t.subscribe('larga',{identity:other,ttlMs:90*DAY})).refreshBefore,iso(T0+30*DAY*0.75),'el TTL se acota a 30 días');
    const sub=await t.subscribe('a',{ttlMs:DAY});
    assert.equal(sub.refreshBefore,iso(T0+DAY*0.75));
    const mine=()=>t.stored('evsub').find(s=>s.url===HOOK+'a');
    assert.deepEqual([mine().ttlMs,mine().expiresAt],[DAY,iso(T0+DAY)]);
    t.queue(1,{now:T0+DAY/2});
    assert.equal(await t.flush(T0+DAY/2),1);
    assert.equal(mine().expiresAt,iso(T0+1.5*DAY),'una entrega aceptada extiende a ahora + TTL');
    t.status.set(HOOK+'a',503);
    t.queue(2,{now:T0+DAY});
    await t.flush(T0+DAY);
    assert.equal(mine().expiresAt,iso(T0+1.5*DAY),'una entrega fallida no extiende');
    // Vencida hace días pero en gracia: sigue recibiendo y vuelve a quedar viva.
    t.status.delete(HOOK+'a');
    const late=T0+10*DAY,of=now=>{const s=eventStatus(t.db,{now});return [s.subscriptions,s.graced,s.missing.includes(REVIEW_EVENT)];};
    t.unsubscribe('larga',{identity:other});
    assert.deepEqual(of(late),[0,1,false],'en gracia no cuenta como viva pero tampoco como faltante');
    assert.equal(t.queue(3,{now:late}),1);
    assert.equal(await t.flush(late),2,'salen el aviso nuevo y el que estaba en reintento');
    assert.deepEqual(of(late),[1,0,false]);
    assert.equal(mine().expiresAt,iso(late+DAY),'dos entregas en el mismo instante no la mueven dos veces');
    // Pasada la gracia se limpia: lo pendiente se cierra y lo nuevo queda guardado.
    t.status.set(HOOK+'a',503);
    t.queue(5,{now:late+1000});
    await t.flush(late+1000);
    const gone=late+DAY+30*DAY+1,before=t.posts.length;
    assert.equal(await t.flush(gone),0);
    assert.equal(t.posts.length,before);
    assert.equal(t.stored('evsub').length,0);
    assert.equal(t.stored('evout').find(d=>d.ticketId===ticket(5)).failureReason,'SUBSCRIPTION_INACTIVE');
    assert.equal(t.queue(6,{now:gone}),0);
    assert.deepEqual([eventStatus(t.db,{now:gone}).undelivered,eventStatus(t.db,{now:gone}).missing],[1,ALL]);
  }finally{t.db.close();}
});

test('410 borra la suscripción; el aviso queda guardado salvo que otra suscripción ya lo reciba',async()=>{
  const t=setup();
  try{
    await t.subscribe('a');await t.subscribe('b',{now:T0+1});
    assert.equal(t.queue(1),2);
    t.status.set(HOOK+'a',410);
    await t.flush();
    let s=eventStatus(t.db,{now:T0});
    assert.deepEqual([s.subscriptions,s.accepted,s.failed,s.undelivered],[1,1,1,0]);
    assert.deepEqual(t.stored('evsub').map(x=>x.url),[HOOK+'b']);
    // La última suscripción responde 410: nadie recibió el aviso, queda guardado.
    t.status.set(HOOK+'b',410);
    assert.equal(t.queue(2),1);
    await t.flush();
    s=eventStatus(t.db,{now:T0});
    assert.deepEqual([s.subscriptions,s.undelivered,s.missing.includes(REVIEW_EVENT)],[0,1,true]);
    await t.subscribe('c',{now:T0+10});
    assert.equal(t.queue(2,{now:T0+10}),0,'el aviso que la suscripción nueva adoptó no se duplica');
    assert.equal(await t.flush(T0+10),1);
    assert.deepEqual(t.posts.filter(p=>p.url===HOOK+'c').map(p=>p.body.data.ticketId),[ticket(2)]);
    assert.equal(await t.flush(T0+20),0);
  }finally{t.db.close();}
});

test('un recordatorio guardado y el reaviso del ticket abierto al suscribirse despiertan una sola vez',async()=>{
  const t=setup();
  try{
    assert.equal(t.queue(1,{reminder:1}),0);
    assert.equal(eventStatus(t.db,{now:T0}).undelivered,1);
    await t.subscribe('a',{now:T0+1});
    assert.equal(t.queue(1,{now:T0+1}),0,'el aviso simple no se suma al recordatorio que la suscripción adoptó');
    assert.equal(await t.flush(T0+1),1);
    assert.deepEqual(t.posts.map(p=>p.body.data),[{ticketId:ticket(1)}]);
    assert.equal(t.queue(2,{now:T0+2}),1,'otro ticket sale normal');
    assert.equal(queueEvent(t.db,{clientId:me.clientId,ticketId:ticket(2),name:REVIEW_DONE_EVENT,data:{verdict:'APPROVE'},now:T0+2}),0,
      'otro evento del mismo ticket no se confunde: sin monitor queda guardado');
    assert.equal(t.queue(1,{now:T0+2,reminder:2}),1,'un recordatorio posterior sigue siendo un aviso nuevo');
  }finally{t.db.close();}
});

test('un aviso que pierde todas sus suscripciones se guarda una sola vez y nunca si ya se entregó',async()=>{
  const t=setup(),u=setup();
  try{
    // Las dos suscripciones responden 410 al mismo aviso: queda una copia guardada.
    assert.equal(t.queue(1),0);
    await t.subscribe('a',{now:T0+1});
    await t.subscribe('b',{now:T0+2});
    assert.equal(t.queue(1,{now:T0+3}),1,'solo la suscripción que no lo tenía recibe copia');
    t.status.set(HOOK+'a',410);t.status.set(HOOK+'b',410);
    await t.flush(T0+4);
    const s=eventStatus(t.db,{now:T0+4});
    assert.deepEqual([s.subscriptions,s.undelivered,s.pending,s.failed],[0,1,0,0]);
    // Ya entregado por una suscripción: al caer la otra no vuelve a guardarse.
    u.queue(1);
    await u.subscribe('a',{now:T0+1});
    assert.equal(await u.flush(T0+1),1);
    await u.subscribe('b',{now:T0+2});
    assert.equal(u.queue(1,{now:T0+3}),1);
    assert.equal(u.queue(2,{now:T0+3}),2);
    u.status.set(HOOK+'a',410);u.status.set(HOOK+'b',503);
    await u.flush(T0+3);
    assert.deepEqual(u.stored('evsub').map(x=>x.url),[HOOK+'b']);
    u.unsubscribe('b',{now:T0+4});
    assert.deepEqual(u.stored('evout').filter(d=>d.state==='UNDELIVERED').map(d=>d.ticketId),[ticket(2)]);
    assert.equal(u.stored('evsub').length,0);
  }finally{t.db.close();u.db.close();}
});

test('avisos sin destinatario: se guardan con tope 50 por cliente, caducan a los 7 días y salen al suscribirse',async()=>{
  const t=setup(),u=setup();
  try{
    for(let i=1;i<=55;i++)assert.equal(t.queue(i,{now:T0+i}),0,'guardar no cuenta como encolado');
    assert.equal(t.queue(55,{now:T0+55}),0,'repetir el mismo aviso no lo duplica');
    assert.deepEqual([eventStatus(t.db,{now:T0+60}).undelivered,eventStatus(t.db,{now:T0+60}).pending],[50,0]);
    assert.equal(await t.flush(T0+60),0,'sin suscripción no sale nada');
    // Ni otro cliente ni otro nombre de evento los adoptan.
    await t.subscribe('otro',{identity:other,now:T0+61});
    await t.subscribe('done',{name:REVIEW_DONE_EVENT,now:T0+61});
    assert.equal(await t.flush(T0+61),0);
    assert.equal(eventStatus(t.db,{now:T0+61}).undelivered,50);
    await t.subscribe('ready',{now:T0+70});
    assert.equal(await t.flush(T0+70),50);
    const got=t.posts.map(p=>{assert.equal(p.url,HOOK+'ready');return p.body.data.ticketId;});
    assert.ok(!got.includes(ticket(5))&&got.includes(ticket(6))&&got.includes(ticket(55)),'se botan los más viejos');
    assert.equal(eventStatus(t.db,{now:T0+70}).undelivered,0);
    // Caducidad.
    u.queue(1);
    assert.deepEqual([eventStatus(u.db,{now:T0+7*DAY-1}).undelivered,eventStatus(u.db,{now:T0+7*DAY}).undelivered],[1,0]);
    await u.subscribe('a',{now:T0+7*DAY});
    assert.equal(await u.flush(T0+7*DAY),0,'un aviso caducado no se entrega');
    assert.equal(u.stored('evout').length,0);
  }finally{t.db.close();u.db.close();}
});

test('los avisos de proyecto también se guardan; desuscribirse conserva lo que no salió y revocar el cliente lo bota',async()=>{
  const t=setup();
  try{
    const hito={projectId:'zp_1234567890abcdef',repo:'o/r',milestoneId:'core',revision:3};
    const listo={projectId:hito.projectId,repo:'o/r',revision:4};
    assert.equal(queueEvent(t.db,{clientId:me.clientId,name:PROJECT_MILESTONE_EVENT,data:hito,now:T0}),0);
    assert.equal(queueEvent(t.db,{clientId:me.clientId,name:PROJECT_DELIVERY_EVENT,data:listo,now:T0}),0);
    assert.equal(eventStatus(t.db,{now:T0}).undelivered,2);
    await t.subscribe('hitos',{name:PROJECT_MILESTONE_EVENT,now:T0+1});
    await t.flush(T0+1);
    assert.deepEqual(t.posts.map(p=>[p.body.name,p.body.data]),[[PROJECT_MILESTONE_EVENT,hito]]);
    assert.equal(eventStatus(t.db,{now:T0+1}).undelivered,1,'el de entrega sigue esperando a su monitor');
    // Un aviso en reintento cuando el anfitrión se desuscribe: queda guardado.
    t.status.set(HOOK+'hitos',503);
    assert.equal(queueEvent(t.db,{clientId:me.clientId,name:PROJECT_MILESTONE_EVENT,data:{...hito,milestoneId:'api'},now:T0+2}),1);
    await t.flush(T0+2);
    t.unsubscribe('hitos',{name:PROJECT_MILESTONE_EVENT,now:T0+3});
    let s=eventStatus(t.db,{now:T0+3});
    assert.deepEqual([s.subscriptions,s.pending,s.undelivered,s.accepted],[0,0,2,0]);
    t.unsubscribe('hitos',{name:PROJECT_MILESTONE_EVENT,now:T0+3});
    await t.subscribe('hitos2',{name:PROJECT_MILESTONE_EVENT,now:T0+4});
    assert.equal(await t.flush(T0+4),1);
    assert.deepEqual([t.posts.at(-1).url,t.posts.at(-1).body.data.milestoneId],[HOOK+'hitos2','api']);
    assert.equal(dropClientEvents(t.db,{clientId:me.clientId,now:T0+5}),1);
    s=eventStatus(t.db,{now:T0+5});
    assert.deepEqual([s.subscriptions,s.undelivered,s.missing],[0,0,ALL]);
  }finally{t.db.close();}
});

test('una fila vieja sin ttlMs, name ni notice sigue funcionando y se renueva a 7 días',async()=>{
  const t=setup();
  try{
    const legacy={schema:'zana.evsub.v1',id:'sub_legacy',ownerClient:me.clientId,host:me.host,url:HOOK+'vieja',secret:SECRET,
      expiresAt:iso(T0+3*DAY),verifiedAt:iso(T0-4*DAY)};
    t.putRow('evsub',legacy);
    // Todavía viva: una legacy ya vencida no tiene gracia (tests/review-events-fixes.test.mjs).
    const s=eventStatus(t.db,{now:T0});
    assert.deepEqual([s.subscriptions,s.graced,s.missing.includes(REVIEW_EVENT)],[1,0,false]);
    assert.equal(t.queue(1),1);
    assert.equal(await t.flush(),1);
    assert.equal(t.posts[0].url,HOOK+'vieja');
    assert.equal(t.stored('evsub')[0].expiresAt,iso(T0+7*DAY),'sin ttlMs se asume 7 días');
    // Un ttlMs guardado fuera de rango se acota a 30 días; uno inválido vale 7.
    t.putRow('evsub',{...legacy,ttlMs:400*DAY});
    t.queue(2,{now:T0+DAY});await t.flush(T0+DAY);
    assert.equal(t.stored('evsub')[0].expiresAt,iso(T0+31*DAY));
    t.putRow('evsub',{...legacy,ttlMs:5});
    t.queue(3,{now:T0+DAY});await t.flush(T0+DAY);
    assert.equal(t.stored('evsub')[0].expiresAt,iso(T0+8*DAY));
    // Un aviso anterior (sin notice ni queuedAt) cuya suscripción responde 410 se guarda con su id.
    t.putRow('evout',{schema:'zana.evout.v1',id:'evt_legacy',subId:'sub_legacy',ticketId:ticket(9),state:'PENDING',attempts:0,
      nextAt:T0,lastStatus:null,terminalAt:null});
    // Un guardado sin fecha no cuenta y la limpieza lo bota.
    t.putRow('evout',{schema:'zana.evout.v1',id:'evt_raro',subId:null,ownerClient:me.clientId,ticketId:ticket(8),state:'UNDELIVERED'});
    assert.equal(eventStatus(t.db,{now:T0+2*DAY}).undelivered,0);
    // Un aviso cuya suscripción ya no existe, o que agotó sus intentos, se cierra sin enviarse.
    const base={schema:'zana.evout.v1',ticketId:ticket(7),state:'PENDING',nextAt:T0-1,lastStatus:null,terminalAt:null};
    t.putRow('evout',{...base,id:'evt_huerfano',subId:'sub_no_existe',attempts:0});
    t.putRow('evout',{...base,id:'evt_agotado',subId:'sub_legacy',attempts:5});
    t.status.set(HOOK+'vieja',410);
    await t.flush(T0+2*DAY);
    assert.deepEqual(t.stored('evout').filter(d=>d.state==='UNDELIVERED').map(d=>[d.id,d.queuedAt,d.ownerClient]),
      [['evt_legacy',T0+2*DAY,me.clientId]]);
    assert.deepEqual(t.posts.at(-1).body.data,{ticketId:ticket(9)});
    assert.deepEqual(['evt_huerfano','evt_agotado'].map(id=>t.stored('evout').find(x=>x.id===id).failureReason),
      ['SUBSCRIPTION_INACTIVE','ATTEMPTS_EXHAUSTED']);
  }finally{t.db.close();}
});

test('health muestra undelivered, graced y missing sin URLs, secretos ni clientes, y no los cuenta como problema',async()=>{
  const eventPost=async(url,headers,body)=>{
    const parsed=JSON.parse(body);
    return {status:200,body:JSON.stringify(parsed.type==='verification'?{challenge:parsed.challenge}:{})};
  };
  const f=await remoteFixture({runtimeOptions:{eventPost}});
  try{
    const identity={clientId:'zc_monitor',host:'zana-chatgpt'};
    let health=await f.runtime.health();
    assert.deepEqual(health.events,{subscriptions:0,pending:0,accepted:0,failed:0,undelivered:0,graced:0,missing:ALL});
    assert.deepEqual([health.status,health.problems],['ok',[]],'sin monitores el servidor sigue sano: es informativo');
    await f.runtime.events.subscribe(identity,{name:REVIEW_EVENT,arguments:{host:'zana-chatgpt'},
      delivery:{mode:'webhook',url:HOOK+'salud',secret:SECRET}});
    await remoteWrite(db=>{
      queueEvent(db,{clientId:identity.clientId,ticketId:ticket(1),name:REVIEW_DONE_EVENT,data:{verdict:'APPROVE'}});
      const row=db.prepare("SELECT key,value FROM metadata WHERE key LIKE 'zana:evsub:%'").get();
      db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify({...JSON.parse(row.value),expiresAt:iso(Date.now()-DAY)}),row.key);
    });
    health=await f.runtime.health();
    assert.deepEqual(health.events,{subscriptions:0,pending:0,accepted:0,failed:0,undelivered:1,graced:1,missing:ALL.slice(1)});
    assert.deepEqual([health.status,health.problems],['ok',[]]);
    const text=JSON.stringify(health.events);
    assert.ok(!text.includes('whsec_')&&!text.includes('hooks.')&&!text.includes('zc_monitor'));
    assert.deepEqual(await remoteRead(db=>missingEvents(db,{clientId:'zc_otro'})),ALL,'por cliente: las suscripciones ajenas no cuentan');
    assert.deepEqual(await remoteRead(db=>missingEvents(db,{clientId:identity.clientId})),ALL.slice(1));
    // GET /health: el detalle sale solo en local; por el túnel no.
    const server=createHttpServer({runtime:{health:()=>f.runtime.health()},oauth:null,settings:{allowedHosts:['127.0.0.1','localhost']},reviewSweepMs:0});
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    try{
      const base='http://127.0.0.1:'+server.address().port;
      const local=await fetch(base+'/health');
      assert.equal(local.status,200);
      assert.deepEqual((await local.json()).events,health.events);
      const tunnel=await (await fetch(base+'/health',{headers:{'cf-connecting-ip':'203.0.113.9'}})).json();
      assert.deepEqual([tunnel.status,tunnel.events],['ok',undefined]);
    }finally{server.closeAllConnections();await new Promise(ok=>server.close(ok));}
  }finally{await f.cleanup();}
});
