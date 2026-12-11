// Eventos MCP con entrega por webhook: el servidor avisa al anfitrión que hay
// una revisión lista y el anfitrión despierta una ejecución nueva que la
// reclama. Aquí no se llama a ningún modelo: solo sale un puntero opaco
// (el id del ticket), firmado, hacia el callback que el propio anfitrión
// registró y verificó. El aviso no concede nada: quien reclama vuelve a
// autenticarse por OAuth y pasa las mismas reglas de siempre.
//
// Procedencia: portado de riquelmechile/panter-ai (src/core/workforce-events.ts,
// del mismo autor), adaptado a un solo host y a la base de estado de ZanaLLaima.
// Protocolo: https://developers.openai.com/plugins/build/mcp-events
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import {BlockList,isIP} from 'node:net';

export const REVIEW_EVENT='zana.review.ready';
export const REVIEW_DONE_EVENT='zana.review.done';
export const PROJECT_MILESTONE_EVENT='zana.project.milestone_done';
export const PROJECT_DELIVERY_EVENT='zana.project.ready_to_deliver';
const PROJECT_EVENTS=[PROJECT_MILESTONE_EVENT,PROJECT_DELIVERY_EVENT];
const EVENT_NAMES=[REVIEW_EVENT,REVIEW_DONE_EVENT,...PROJECT_EVENTS];
const SUB='zana:evsub:',OUT='zana:evout:';
const MAX_TTL_MS=30*86_400_000,MAX_SUBSCRIPTIONS_PER_CLIENT=16,MAX_OUTSTANDING=200,MAX_ATTEMPTS=5,HISTORY_MS=7*86_400_000;
// Las filas anteriores a la renovación deslizante no guardan su TTL: valían 7 días.
const LEGACY_TTL_MS=7*86_400_000;
// Vencimiento blando: una suscripción vencida sigue recibiendo avisos durante la gracia.
const GRACE_MS=30*86_400_000;
// Avisos sin destinatario: se guardan por cliente hasta que alguien se suscriba.
const MAX_UNDELIVERED_PER_CLIENT=50,UNDELIVERED_MS=7*86_400_000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=(code,msg)=>{const e=new Error(code+': '+msg);e.code=code;throw e;};
const hash=v=>createHash('sha256').update(v).digest('hex');
const iso=ms=>new Date(ms).toISOString();

// Direcciones a las que el servidor nunca debe llamar (red interna, enlace local, documentación).
const blocked=new BlockList();
for(const [ip,mask] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],
  ['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]])
  blocked.addSubnet(ip,mask,'ipv4');
for(const [ip,mask] of [['::',128],['::1',128],['fc00::',7],['fe80::',10],['ff00::',8],['2001:db8::',32],['2001:10::',28]])
  blocked.addSubnet(ip,mask,'ipv6');
export function publicIp(ip){
  const family=isIP(ip);
  if(!family||(family===6&&!String(ip).toLowerCase().startsWith('2')))return false;
  return !blocked.check(ip,family===4?'ipv4':'ipv6');
}
export function validCallback(raw){
  let u=null;
  try{u=typeof raw==='string'&&raw.length<=2048?new URL(raw):null;}catch{}
  const host=u?.hostname.toLowerCase()??'';
  if(!u||u.protocol!=='https:'||!host.includes('.')||isIP(host)!==0||u.username||u.password||u.port||u.hash||
    host==='localhost'||['.localhost','.internal','.local','.test','.invalid','.example'].some(s=>host.endsWith(s)))
    fail('INVALID_CALLBACK','Only public HTTPS callback endpoints are allowed');
  return u;
}
function secretBytes(secret){
  const raw=typeof secret==='string'&&/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)?secret.slice(6):'';
  const bytes=Buffer.from(raw,'base64');
  if(bytes.length<24||bytes.length>64||bytes.toString('base64')!==raw)fail('INVALID_SECRET','Invalid webhook signing secret');
  return bytes;
}
// Standard Webhooks: firma de "id.timestamp.cuerpo" con el secreto del anfitrión.
export function webhookHeaders(secret,id,subscriptionId,body,signedAt=Math.floor(Date.now()/1000)){
  const timestamp=String(signedAt);
  return {'content-type':'application/json','webhook-id':id,'webhook-timestamp':timestamp,
    'webhook-signature':'v1,'+createHmac('sha256',secretBytes(secret)).update(id+'.'+timestamp+'.'+body).digest('base64'),
    'X-MCP-Subscription-Id':subscriptionId};
}
// POST saliente: resuelve el DNS en cada llamada, rechaza cualquier respuesta
// privada y fija una dirección ya validada para la conexión TLS. Sin
// redirecciones, con tope de tiempo y de tamaño de respuesta.
export async function safeWebhookPost(url,headers,body){
  const u=validCallback(url);
  const records=await lookup(u.hostname,{all:true,verbatim:true});
  if(!records.length||!records.every(r=>publicIp(r.address)))fail('INVALID_CALLBACK','Unsafe webhook destination');
  const {address,family}=records[0];
  return new Promise((resolve,reject)=>{
    const req=request(u,{method:'POST',servername:u.hostname,timeout:7000,maxHeaderSize:16384,
      lookup:(_host,opts,cb)=>opts.all?cb(null,[{address,family}]):cb(null,address,family),
      headers:{...headers,'content-length':Buffer.byteLength(body)}},res=>{
      const chunks=[];let total=0;
      res.on('data',chunk=>{total+=chunk.length;if(total>8192)req.destroy(new Error('Webhook response too large'));else chunks.push(chunk);});
      res.on('end',()=>resolve({status:res.statusCode??0,body:Buffer.concat(chunks).toString('utf8')}));
      res.on('error',reject);
    });
    req.on('timeout',()=>req.destroy(new Error('Webhook timeout')));
    req.on('error',reject);req.end(body);
  });
}

const rows=(db,prefix)=>db.prepare('SELECT value FROM metadata WHERE key LIKE ?').all(prefix+'%').flatMap(x=>{try{return [JSON.parse(x.value)];}catch{return [];}});
const put=(db,prefix,row)=>db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(prefix+row.id,JSON.stringify(row));
const del=(db,prefix,id)=>db.prepare('DELETE FROM metadata WHERE key=?').run(prefix+id);
const live=(s,now)=>Date.parse(s.expiresAt)>now;
// Una fila con ttlMs se creó o renovó con la renovación deslizante; sin él es una fila anterior (legacy).
const hasTtl=s=>Number.isInteger(s.ttlMs)&&s.ttlMs>=60_000;
// Viva o en gracia: mientras sea utilizable se le siguen entregando avisos. La gracia vale solo para
// filas con ttlMs: una fila legacy ya vencida no revive (ni recibe avisos ni se renueva).
const usable=(s,now)=>Date.parse(s.expiresAt)+(hasTtl(s)?GRACE_MS:0)>now;
const nameOf=x=>x.name??REVIEW_EVENT;
const ttlOf=s=>hasTtl(s)?Math.min(MAX_TTL_MS,s.ttlMs):LEGACY_TTL_MS;
const terminal=d=>d.state==='ACCEPTED'||d.state==='FAILED';
const held=d=>d.state==='UNDELIVERED';
// Guarda un aviso que se quedó sin suscripción (estado UNDELIVERED, sin subId) para
// entregarlo cuando el cliente vuelva a suscribirse a ese nombre. Tope por cliente:
// se botan los más viejos.
function hold(db,d,clientId,now){
  const id=d.notice??d.id;
  del(db,OUT,d.id);
  // El mismo aviso ya está guardado, en camino o entregado por otra suscripción: no se repite.
  // Si solo quedó una copia fallida, se guarda de nuevo encima.
  if(id!==d.id&&rows(db,OUT).some(x=>x.id===id&&x.state!=='FAILED'))return;
  put(db,OUT,{...d,id,subId:null,ownerClient:clientId,state:'UNDELIVERED',attempts:0,nextAt:now,lastStatus:null,
    terminalAt:null,queuedAt:d.queuedAt??now});
  const mine=rows(db,OUT).filter(x=>held(x)&&x.ownerClient===clientId).sort((a,b)=>b.queuedAt-a.queuedAt||a.id.localeCompare(b.id));
  for(const old of mine.slice(MAX_UNDELIVERED_PER_CLIENT))del(db,OUT,old.id);
}
// Borra una suscripción. Con keep, ningún aviso suyo sin entregar se pierde: si otra suscripción
// utilizable del mismo cliente y nombre ya tiene su copia (en camino o entregada) se cierra; si
// ninguna la tiene (un UNDELIVERED adoptado solo lo tiene la suscripción que lo adoptó) se reasigna
// a una de ellas, las vivas primero; y si al cliente no le queda ninguna, vuelve a quedar guardado
// (UNDELIVERED) hasta la próxima suscripción. Sin keep no se guarda nada: se cierran, salvo que
// `reassign` (la limpieza de suscripciones vencidas) encuentre otra suscripción que los reciba.
function dropSub(db,sub,now,keep=true,reassign=keep){
  del(db,SUB,sub.id);
  const others=reassign?rows(db,SUB).filter(s=>s.ownerClient===sub.ownerClient&&nameOf(s)===nameOf(sub)&&usable(s,now))
    .sort((a,b)=>live(b,now)-live(a,now)||Date.parse(b.expiresAt)-Date.parse(a.expiresAt)||a.id.localeCompare(b.id)):[];
  const all=rows(db,OUT);
  for(const d of all)if(d.subId===sub.id&&!terminal(d)){
    const notice=d.notice??d.id;
    const copied=all.some(x=>x.id!==d.id&&x.state!=='FAILED'&&(x.notice??x.id)===notice&&others.some(s=>s.id===x.subId));
    if(copied||(!keep&&!others.length))put(db,OUT,{...d,state:'FAILED',terminalAt:now,failureReason:'SUBSCRIPTION_INACTIVE'});
    else if(others.length)put(db,OUT,{...d,subId:others[0].id,state:'PENDING',attempts:0,nextAt:now});
    else hold(db,d,sub.ownerClient,now);
  }
}
// Limpieza: suscripciones que ya no son utilizables (pasadas de la gracia, o legacy vencidas),
// historial viejo y avisos guardados caducados.
function sweep(db,now){
  for(const s of rows(db,SUB))if(!usable(s,now))dropSub(db,s,now,false,true);
  for(const d of rows(db,OUT)){
    if(terminal(d)?now-(d.terminalAt??0)>=HISTORY_MS:held(d)&&now-(d.queuedAt??0)>=UNDELIVERED_MS)del(db,OUT,d.id);
  }
}
const subId=({clientId,host},url,name=REVIEW_EVENT)=>'sub_'+hash([clientId,host,url,name].join('\n')).slice(0,32);
// El filtro del anfitrión debe nombrar su propio host: la identidad sale del OAuth, no del filtro.
function check(identity,input){
  if(![REVIEW_EVENT,REVIEW_DONE_EVENT,...PROJECT_EVENTS].includes(input?.name))fail('UNKNOWN_EVENT','Unknown event');
  const args=input.arguments;
  if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length!==1||args.host!==identity.host)
    fail('INVALID_EVENT_FILTER','Event filter must match the authenticated host');
}

export function listEvents({host}){
  return {ttlMs:0,cacheScope:'private',events:[{name:REVIEW_EVENT,delivery:['webhook'],
    description:'A review ticket of this account is ready. Start a new run, load the zana-4r skill and claim it with zana_review_claim.',
    inputSchema:{type:'object',properties:{host:{type:'string',enum:[host]}},required:['host'],additionalProperties:false},
    payloadSchema:{type:'object',properties:{ticketId:{type:'string',format:'uuid'}},required:['ticketId'],additionalProperties:false}},
    {name:REVIEW_DONE_EVENT,delivery:['webhook'],description:'A 4R review finished or a ticket expired without verdict (EXPIRED). Start a new run, load zana-project-orchestrator, adopt the mission and resume it.',
      inputSchema:{type:'object',properties:{host:{type:'string',enum:[host]}},required:['host'],additionalProperties:false},
      payloadSchema:{type:'object',properties:{ticketId:{type:'string',format:'uuid'},verdict:{type:'string',enum:['APPROVE','REQUEST_CHANGES','EXPIRED']}},required:['ticketId','verdict'],additionalProperties:false}},
    ...PROJECT_EVENTS.map((name)=>({name,delivery:['webhook'],
      description:name===PROJECT_MILESTONE_EVENT
        ?'A milestone is done: start a new run, load zana-project-orchestrator and call zana_project_next.'
        :'The project is ready to deliver: start a new run, load zana-project-orchestrator and follow its READY_TO_DELIVER step (zana_project_delivery_status).',
      inputSchema:{type:'object',properties:{host:{type:'string',enum:[host]}},required:['host'],additionalProperties:false},
      payloadSchema:{type:'object',properties:{projectId:{type:'string'},repo:{type:'string'},
        ...(name===PROJECT_MILESTONE_EVENT?{milestoneId:{type:'string'}}:{}),revision:{type:'integer'}},
        required:name===PROJECT_MILESTONE_EVENT?['projectId','repo','milestoneId','revision']:['projectId','repo','revision'],
        additionalProperties:false}}))]};
}

// rw: transacción de escritura. post: envío saliente (safeWebhookPost en producción).
export async function subscribeEvent({rw,post=safeWebhookPost,identity,input,now=()=>Date.now()}){
  check(identity,input);
  if(input.cursor!==undefined&&input.cursor!==null)fail('EVENT_REPLAY_UNSUPPORTED','Event replay not supported');
  if(input.delivery?.mode!=='webhook')fail('INVALID_CALLBACK','Webhook delivery required');
  const url=validCallback(input.delivery.url).toString(),secret=input.delivery.secret;
  secretBytes(secret);
  const requested=input.ttlMs===undefined||input.ttlMs===null?MAX_TTL_MS:input.ttlMs;
  if(!Number.isInteger(requested)||requested<60_000)fail('INVALID_EVENT_TTL','Invalid event subscription TTL');
  const ttl=Math.min(MAX_TTL_MS,requested),id=subId(identity,url,input.name);
  const known=await rw(db=>rows(db,SUB).find(s=>s.id===id&&live(s,now())&&s.secret===secret));
  if(!known){
    // El anfitrión prueba que controla el callback devolviendo el desafío.
    const challenge=randomBytes(24).toString('base64url'),body=JSON.stringify({type:'verification',challenge});
    let answer;
    try{answer=await post(url,webhookHeaders(secret,'msg_verification_'+randomBytes(12).toString('hex'),id,body),body);}
    catch{fail('CALLBACK_ENDPOINT_ERROR','CallbackEndpointError: connection or TLS failure');}
    if(answer.status<200||answer.status>=300)fail('CALLBACK_ENDPOINT_ERROR','CallbackEndpointError: verification HTTP error');
    let got='';
    try{got=JSON.parse(answer.body)?.challenge;}catch{}
    const a=Buffer.from(typeof got==='string'?got:''),b=Buffer.from(challenge);
    if(a.length!==b.length||!timingSafeEqual(a,b))fail('CALLBACK_ENDPOINT_ERROR','CallbackEndpointError: challenge_failed');
  }
  const expiresAt=iso(now()+ttl);
  await rw(db=>{
    const t=now();
    sweep(db,t);
    // Con el tope lleno no se falla: la nueva reemplaza a la más antigua del mismo
    // nombre o, si no hay, a la más antigua del cliente (la que lleva más sin renovarse).
    const mine=rows(db,SUB).filter(s=>s.ownerClient===identity.clientId&&s.id!==id);
    if(mine.length>=MAX_SUBSCRIPTIONS_PER_CLIENT){
      const age=s=>Date.parse(s.verifiedAt),same=mine.filter(s=>nameOf(s)===input.name);
      dropSub(db,(same.length?same:mine).sort((a,b)=>age(a)-age(b)||a.id.localeCompare(b.id))[0],t);
    }
    put(db,SUB,{schema:'zana.evsub.v1',id,ownerClient:identity.clientId,host:identity.host,name:input.name,url,secret,expiresAt,ttlMs:ttl,verifiedAt:iso(t)});
    // Los avisos guardados de este cliente para este nombre salen en el siguiente vaciado.
    for(const d of rows(db,OUT))if(held(d)&&d.ownerClient===identity.clientId&&nameOf(d)===input.name)
      put(db,OUT,{...d,subId:id,state:'PENDING',attempts:0,nextAt:t});
  });
  return {id,refreshBefore:iso(Date.parse(expiresAt)-Math.floor(ttl/4)),cursor:null,truncated:false};
}

export function unsubscribeEvent(db,{identity,input,now=Date.now()}){
  check(identity,input);
  const id=subId(identity,validCallback(input.delivery?.url).toString(),input.name);
  const found=rows(db,SUB).find(s=>s.id===id&&s.ownerClient===identity.clientId);
  if(found){
    // Lo que no alcanzó a salir queda guardado para la próxima suscripción; el resto se borra.
    dropSub(db,found,now);
    for(const d of rows(db,OUT))if(d.subId===id)del(db,OUT,d.id);
  }
  return {};
}

// Encola un aviso por cada suscripción utilizable (viva o en gracia) del cliente
// dueño del ticket. Va en la misma transacción que emite el ticket. Devuelve
// cuántos encoló para entrega inmediata. Si el cliente no tiene ninguna
// suscripción para ese nombre, el aviso no se descarta: queda guardado
// (UNDELIVERED, no cuenta en el resultado) hasta que se suscriba.
// `reminder` (entero >= 1, opcional) entra en el hash del id: un recordatorio del mismo ticket
// no se deduplica contra el aviso original. Sin `reminder` el id no cambia.
export function queueEvent(db,{clientId,ticketId,name=REVIEW_EVENT,data=null,now=Date.now(),reminder=null}){
  const project=PROJECT_EVENTS.includes(name);
  if(reminder!==null&&(!Number.isSafeInteger(reminder)||reminder<1))fail('INVALID_EVENT_POINTER','reminder debe ser un entero >= 1');
  if(![REVIEW_EVENT,REVIEW_DONE_EVENT,...PROJECT_EVENTS].includes(name))fail('UNKNOWN_EVENT','Unknown event');
  if(name===REVIEW_DONE_EVENT&&(!data||!['APPROVE','REQUEST_CHANGES','EXPIRED'].includes(data.verdict)))fail('INVALID_EVENT_POINTER','Invalid review verdict');
  if(project){
    const fields=name===PROJECT_MILESTONE_EVENT?['milestoneId','projectId','repo','revision']:['projectId','repo','revision'];
    if(!data||typeof data!=='object'||Array.isArray(data)||JSON.stringify(Object.keys(data).sort())!==JSON.stringify(fields)||
      !['projectId','repo',...(name===PROJECT_MILESTONE_EVENT?['milestoneId']:[])].every(k=>typeof data[k]==='string'&&data[k].length>0&&data[k].length<=200)||
      !Number.isSafeInteger(data.revision)||data.revision<0)fail('INVALID_EVENT_POINTER','Only project pointers are allowed');
  }else if(!UUID.test(String(ticketId)))fail('INVALID_EVENT_POINTER','El aviso solo lleva el id del ticket');
  const key=project?JSON.stringify(name===PROJECT_MILESTONE_EVENT?
    [data.projectId,data.milestoneId,data.revision]:[data.projectId,data.revision]):ticketId;
  sweep(db,now);
  const all=rows(db,OUT),subs=rows(db,SUB).filter(s=>s.ownerClient===clientId&&usable(s,now)&&nameOf(s)===name);
  let added=0,notice=null,outstanding=all.filter(d=>!terminal(d)&&!held(d)).length;
  const row=id=>({schema:'zana.evout.v1',id,notice,ticketId:project?null:ticketId,name,
    data:project?Object.fromEntries(Object.keys(data).map(k=>[k,data[k]])):
      name===REVIEW_DONE_EVENT?{ticketId,verdict:data.verdict}:{ticketId},
    attempts:0,nextAt:now,lastStatus:null,terminalAt:null,queuedAt:now});
  // La primera vuelta es una suscripción de mentira: con la misma fórmula sale `notice`,
  // el id del aviso sin importar la suscripción. Con él se guarda el aviso sin
  // destinatario y se evita duplicarlo cuando una suscripción nueva lo adopta.
  for(const sub of [{id:'held:'+clientId,held:true},...subs]){
    const id='evt_'+hash(sub.id+':'+(name===REVIEW_DONE_EVENT||project?name+':':'')+key+(reminder?':r'+reminder:'')).slice(0,32);
    if(sub.held){
      notice=id;
      // Un recordatorio sin suscripción no apila otro aviso guardado del mismo ticket.
      if(!subs.length&&!all.some(d=>d.id===id||(reminder&&held(d)&&d.ticketId===ticketId&&nameOf(d)===name)))hold(db,{...row(id),subId:null},clientId,now);
      continue;
    }
    // Tampoco sale el aviso simple de un ticket si esta suscripción ya tiene en camino
    // otro aviso de ese ticket (un recordatorio guardado que acaba de adoptar).
    if(all.some(d=>d.id===id||(d.subId===sub.id&&(d.notice===notice||
      (!reminder&&!project&&!terminal(d)&&d.ticketId===ticketId&&nameOf(d)===name)))))continue;
    if(outstanding>=MAX_OUTSTANDING)fail('EVENT_BACKLOG_LIMIT','MCP event backlog limit reached');
    put(db,OUT,{...row(id),subId:sub.id,state:'PENDING'});
    outstanding++;added++;
  }
  return added;
}

// Envía lo pendiente. Cada intento se toma dentro de una transacción (queda
// SENDING con su número de intento), así dos vaciados no mandan el mismo.
export async function flushEvents({rw,post=safeWebhookPost,now=()=>Date.now(),limit=10}){
  let attempted=0;
  for(let n=0;n<Math.min(20,limit);n++){
    const item=await rw(db=>{
      const t=now();
      if(n===0)sweep(db,t);
      const subs=rows(db,SUB);
      // Los avisos guardados (UNDELIVERED) no salen hasta que una suscripción los adopte.
      for(const next of rows(db,OUT).filter(d=>!terminal(d)&&!held(d)&&d.nextAt<=t).sort((a,b)=>a.nextAt-b.nextAt)){
        const sub=subs.find(s=>s.id===next.subId&&usable(s,t));
        if(!sub||next.attempts>=MAX_ATTEMPTS){
          put(db,OUT,{...next,state:'FAILED',terminalAt:t,failureReason:sub?'ATTEMPTS_EXHAUSTED':'SUBSCRIPTION_INACTIVE'});
          continue;
        }
        const taken={...next,attempts:next.attempts+1,state:'SENDING',nextAt:t+60_000};
        put(db,OUT,taken);
        return {delivery:taken,sub};
      }
      return null;
    });
    if(!item)break;
    attempted++;
    const {delivery,sub}=item;
    const body=JSON.stringify({eventId:delivery.id,name:delivery.name??REVIEW_EVENT,timestamp:iso(now()),data:delivery.data??{ticketId:delivery.ticketId},cursor:null});
    let status=null;
    try{status=(await post(sub.url,webhookHeaders(sub.secret,delivery.id,sub.id,body,Math.floor(now()/1000)),body)).status;}
    catch{/* nunca se registra la URL, el secreto ni el error del anfitrión */}
    await rw(db=>{
      const current=rows(db,OUT).find(d=>d.id===delivery.id);
      if(!current||current.state!=='SENDING'||current.attempts!==delivery.attempts)return;
      const t=now(),accepted=status!==null&&status>=200&&status<300;
      const fresh=rows(db,SUB).find(s=>s.id===sub.id);
      if(accepted){
        put(db,OUT,{...current,state:'ACCEPTED',lastStatus:status,terminalAt:t});
        // Renovación deslizante: una entrega aceptada prueba que el monitor sigue ahí. Una fila legacy
        // (sin ttlMs) todavía viva queda desde aquí con su ttlMs (7 días); una legacy ya vencida no se renueva.
        if(fresh&&(hasTtl(fresh)||live(fresh,t))){
          const ttl=ttlOf(fresh),until=Math.max(Date.parse(fresh.expiresAt),t+ttl);
          if(!hasTtl(fresh)||until>Date.parse(fresh.expiresAt))put(db,SUB,{...fresh,ttlMs:ttl,expiresAt:iso(until)});
        }
      }
      // 410: el anfitrión dio de baja ese callback. Se borra la suscripción y el aviso
      // queda guardado para la próxima, salvo que otra suscripción ya lo reciba.
      else if(status===410)dropSub(db,fresh??sub,t);
      else if(status===413||current.attempts>=MAX_ATTEMPTS)put(db,OUT,{...current,state:'FAILED',lastStatus:status,terminalAt:t});
      else put(db,OUT,{...current,state:'PENDING',lastStatus:status,nextAt:t+Math.min(300_000,5000*2**(current.attempts-1))});
    });
  }
  return attempted;
}

// Cuentas para el operador. Un 2xx del anfitrión solo dice que recibió el
// aviso; que haya despertado se ve cuando una sesión nueva reclama el ticket.
// undelivered: avisos guardados sin destinatario. graced: suscripciones vencidas que
// siguen recibiendo. missing: eventos del catálogo sin ninguna suscripción utilizable.
// Solo cuentas y nombres de evento: nunca URLs, secretos ni ids de cliente.
export function eventStatus(db,{now=Date.now()}={}){
  const out=rows(db,OUT),subs=rows(db,SUB);
  return {subscriptions:subs.filter(s=>live(s,now)).length,pending:out.filter(d=>!terminal(d)&&!held(d)).length,
    accepted:out.filter(d=>d.state==='ACCEPTED').length,failed:out.filter(d=>d.state==='FAILED').length,
    undelivered:out.filter(d=>held(d)&&now-(d.queuedAt??0)<UNDELIVERED_MS).length,
    graced:subs.filter(s=>!live(s,now)&&usable(s,now)).length,missing:missingEvents(db,{now})};
}
// Nombres del catálogo sin suscripción viva ni en gracia; con clientId, solo las de ese cliente.
export function missingEvents(db,{clientId=null,now=Date.now()}={}){
  const subs=rows(db,SUB).filter(s=>usable(s,now)&&(clientId===null||s.ownerClient===clientId));
  return EVENT_NAMES.filter(name=>!subs.some(s=>nameOf(s)===name));
}

// Cliente OAuth revocado: se borran sus suscripciones, sus avisos pendientes se
// cierran y los guardados se botan.
export function dropClientEvents(db,{clientId,now=Date.now()}){
  const gone=rows(db,SUB).filter(s=>s.ownerClient===clientId);
  for(const sub of gone)dropSub(db,sub,now,false);
  for(const d of rows(db,OUT))if(held(d)&&d.ownerClient===clientId)del(db,OUT,d.id);
  return gone.length;
}
