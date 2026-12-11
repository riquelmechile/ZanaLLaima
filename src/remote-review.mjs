// Review tickets: the author session asks for one, the user pastes it in a NEW
// conversation, that conversation's session claims it (and becomes read-only
// on the mission), submits the four lenses with evidence, and finalize
// publishes the review signed by the reviewer account on the exact SHA.
// Lens receipts reuse review_receipts (review_id = ticket id); the finalized
// consolidated review is archived in review_archive.
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {canonicalJson} from './actor-assertion.mjs';
import {missionPull} from './github-delivery.mjs';
import {recordActivity,sessionRow,sessionWrote,sessionIsWriter,sessionIsPureReviewer,nowIso,writeAudit,missionClients,remoteMission,rememberPriorClaim} from './remote-state.mjs';
import {UNTESTED_REASON} from './checks.mjs';
import {budgetOf} from './budget.mjs';
import {redactText,envSecrets} from './redact.mjs';
import {lineBudget,lineLimit,EXTEND_MAX,excluded,isTestPath,correctionLimit} from './line-budget.mjs';
// Vía rápida de zana_review_request: completar la unidad de código con checks verdes.
import {completeUnit} from './core.mjs';

export const LENSES=Object.freeze(['risk','readability','reliability','resilience']);
export const SEVERITIES=Object.freeze(['BLOCKER','CRITICAL','WARNING','SUGGESTION']);
export const EXECUTIONS=Object.freeze(['PARALLEL_SUBAGENTS','SEQUENTIAL_SAME_CONVERSATION']);
// Causal origin of a finding: only PREEXISTING (with proof from the base) stops blocking.
export const ORIGINS=Object.freeze(['INTRODUCED','ACTIVATED','WORSENED','PREEXISTING','UNKNOWN']);
const LOCATION=/^[^\s:][^:\n]{0,239}:\d{1,7}(?:-\d{1,7})?$/;
const CODE=/^ZR-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/;
const TICKET_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY=60_000;
export const DIFF_PAGE_BYTES=60_000;
const TERMINAL=['FINALIZED','STALE_SHA','EXPIRED','ABANDONED'];
const LIVE="state IN ('OPEN','CLAIMED','FINALIZING')";
// Avisos repetidos de un ticket (recordatorios de un OPEN sin reclamar y liberaciones de un claim
// ocioso): un solo contador por ticket en metadata, que además numera el aviso (reminder de queueEvent).
export const MAX_REMINDERS=16;
export const REMIND_KEY='zana:review-remind:';
const NEW_REVIEWER='abre una conversación nueva dedicada solo a revisar y reclama allí';
export const CLAIM_PROCEDURE='1) Lee TODAS las páginas del diff con zana_review_diff (page 0 a totalPages-1). '+
  '2) Aplica los 4 lentes (risk, readability, reliability, resilience) con la skill zana-4r: es una sola skill, no cargues otras. '+
  '3) UNA llamada zana_review_finalize con ticket, execution (lo que de verdad ocurrió) y lenses[4], cada uno {lens,findings,evidence}. '+
  'No corrijas código ni inventes evidencia.';
// `procedure` de la respuesta del claim: el procedimiento y, si la liberación por inactividad está
// activa (ZANA_REVIEW_CLAIM_IDLE_MINUTES > 0), el plazo que tiene la revisora entre tools de revisión.
export const claimProcedure=idleMinutes=>CLAIM_PROCEDURE+(idleMinutes>0?' Si pasan '+idleMinutes+
  ' min sin llamar tools de revisión (claim, diff, finalize), el ticket se libera: hay que reclamarlo otra vez y releer el diff.':'');
// Borra el contador de avisos de un ticket que ya no los necesita (reemplazado por un request nuevo,
// STALE_SHA, ABANDONED, EXPIRED o FINALIZED). Dentro de la transacción que cambia el ticket.
export const clearReminders=(db,ticketId)=>db.prepare('DELETE FROM metadata WHERE key=?').run(REMIND_KEY+ticketId);
const hash=s=>createHash('sha256').update(s).digest('hex');
const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function ticketCode(bytes=randomBytes(16)){
  const chars=[...bytes].map(b=>B32[b&31]).join('');
  return 'ZR-'+chars.slice(0,4)+'-'+chars.slice(4,8)+'-'+chars.slice(8,12)+'-'+chars.slice(12,16);
}
export class ReviewError extends Error{constructor(code,message){super(code+': '+message);this.code=code;}}
const fail=(code,message)=>{throw new ReviewError(code,message);};
// Espera máxima de checks sobre un SHA sin ningún check run antes de responder CHECKS_STALLED.
const STALL_MS=600_000;
// El motivo de un veredicto que no es SUCCESS (por ejemplo, solo checks saltados).
const why=verdict=>verdict.untested?' ('+UNTESTED_REASON+')':'';

export function validateLens(lens,findings,evidence){
  if(!LENSES.includes(lens))fail('INVALID_LENS','lens must be one of '+LENSES.join(', '));
  if(!Array.isArray(findings)||findings.length>50)fail('INVALID_FINDINGS','findings must be a list of at most 50');
  findings.forEach((f,i)=>{
    if(!f||typeof f!=='object')fail('INVALID_FINDING','finding '+i+' is not an object');
    if(!SEVERITIES.includes(f.severity))fail('MISSING_SEVERITY','finding '+i+' needs severity '+SEVERITIES.join('|'));
    if(typeof f.location!=='string'||!LOCATION.test(f.location))fail('MISSING_LOCATION','finding '+i+' needs location file:line');
    if(typeof f.evidence!=='string'||!f.evidence.trim()||f.evidence.length>4000)fail('MISSING_EVIDENCE','finding '+i+' needs concrete evidence');
    if(f.title!==undefined&&(typeof f.title!=='string'||f.title.length>300))fail('INVALID_FINDING','finding '+i+' title too long');
    if(!ORIGINS.includes(f.origin))fail('INVALID_FINDING','finding '+i+' needs origin '+ORIGINS.join('|'));
    if(f.proof!==undefined&&(typeof f.proof!=='string'||f.proof.length>2000))fail('INVALID_FINDING','finding '+i+' proof must be a string of at most 2000 characters');
  });
  if(!Array.isArray(evidence)||!evidence.length||evidence.length>20||
     evidence.some(e=>typeof e!=='string'||!e.trim()||e.length>2000))
    fail('MISSING_EVIDENCE','lens evidence must list 1-20 concrete items');
}
// Split a unified diff into pages: per file, then by lines up to
// DIFF_PAGE_BYTES. Each page has a SHA-256 so a re-fetch can be checked.
export function diffPages(text,pageBytes=DIFF_PAGE_BYTES){
  const files=String(text).split(/(?=^diff --git )/m).filter(x=>x.length);
  if(!files.length)files.push('');
  const pages=[];
  for(const chunk of files){
    const m=/^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    const path=m?m[2]:'(sin archivo)';
    const parts=[];let current='';
    for(const line of chunk.split(/(?<=\n)/)){
      for(let piece=line;piece.length;){
        const room=pageBytes-Buffer.byteLength(current);
        if(Buffer.byteLength(piece)<=room){current+=piece;piece='';}
        else if(current){parts.push(current);current='';}
        else{parts.push(piece.slice(0,pageBytes));piece=piece.slice(pageBytes);}
      }
    }
    if(current||!parts.length)parts.push(current);
    parts.forEach((text,i)=>pages.push({page:pages.length,path,part:i+1,parts:parts.length,text,sha256:hash(text)}));
  }
  return pages;
}
export function diffManifest(pages){
  const files=[];
  for(const p of pages){
    let f=files.find(x=>x.path===p.path);
    if(!f){f={path:p.path,pages:[]};files.push(f);}
    f.pages.push(p.page);
  }
  return {totalPages:pages.length,pageBytes:DIFF_PAGE_BYTES,files};
}
// file:line citations of a proof: LOCATION format and a path with / or . (not "16:30").
export const proofLocations=proof=>typeof proof!=='string'?[]:proof.split(/[\s`'"()[\],;]+/)
  .map(t=>t.replace(/[.:]+$/,'')).filter(t=>LOCATION.test(t)&&/[/.]/.test(t.slice(0,t.lastIndexOf(':'))));
export const validProof=proof=>proofLocations(proof).length>0;
// Ruta canónica de una location o de un archivo del PR: \ a /, sin ./ // a/ b/ ni / inicial,
// NFKC, minúsculas y sin espacios (calzar de más solo bloquea más). null: no es una ruta.
export function canonPath(raw){
  const s=String(raw).normalize('NFKC').toLowerCase().replace(/\\/g,'/').replace(/\s+/g,'');
  const parts=s.split('/').filter(x=>x&&x!=='.');
  if(parts.length>1&&/^[ab]$/.test(parts[0]))parts.shift();
  return !parts.length||parts.includes('..')||/\p{C}/u.test(s)?null:parts.join('/');
}
// ¿file:line cae en un archivo que el PR toca? Segmentos enteros de una ruta tocada (s.mjs, src)
// o una ruta tocada como sufijo (o/r/src/s.mjs). Sin la lista de archivos: sí (falla cerrado).
export function inTouchedFile(touched,location){
  const p=canonPath(location.replace(/:[\d-]+$/,''));
  if(p===null||!Array.isArray(touched))return true;
  return touched.some(t=>{const c=canonPath(t);return c===null||('/'+c+'/').includes('/'+p+'/')||p.endsWith('/'+c);});
}
// Archivos del PR en el SHA del ticket (pullFiles), un rename con ambos nombres; null si está truncada.
export const touchedFiles=files=>files.truncated?null:files.flatMap(f=>[f.filename,...(f.previousFilename?[f.previousFilename]:[])]);
const storedTouched=json=>{try{const b=JSON.parse(json);return b.truncated||!Array.isArray(b.touched)?null:b.touched;}catch{return null;}};
// Stored lenses without origin count as UNKNOWN; a PREEXISTING without a valid proof also blocks.
const preexisting=f=>f.origin==='PREEXISTING'&&validProof(f.proof);
const blocking=findings=>findings.some(f=>(f.severity==='BLOCKER'||f.severity==='CRITICAL')&&!preexisting(f));
export const lensDigest=({ticketId,sha,lens,findings,evidence})=>hash(canonicalJson({ticket:ticketId,sha,lens,findings,evidence}));

export function reviewBody({code,ticket,lenses,execution,event}){
  const count=(l,s)=>l.findings.filter(f=>f.severity===s&&!preexisting(f)).length;
  const origin=f=>' Origen: `'+(f.origin??'UNKNOWN')+'`.';
  const lines=['## ZanaLLaima 4R','','<!-- zana-ticket:'+ticket.ticket_id+' -->',
    'Ticket `'+code+'` · PR #'+ticket.pr_number+' · SHA `'+ticket.sha+'`',
    'Ejecución declarada por el anfitrión: '+(execution==='PARALLEL_SUBAGENTS'?
      '4 subagentes en paralelo con contexto fresco':'4 lentes en secuencia en la misma conversación revisora'),
    '','| Lente | BLOCKER | CRITICAL | WARNING | SUGGESTION | preexistentes | hash |','| --- | --- | --- | --- | --- | --- | --- |',
    ...lenses.map(l=>'| '+l.lens+' | '+SEVERITIES.map(s=>count(l,s)).join(' | ')+' | '+l.findings.filter(preexisting).length+
      ' | `'+l.hash.slice(0,16)+'` |'),''];
  const item=f=>'- **'+f.severity+'** `'+f.location+'`'+(f.title?' — '+f.title:'')+'.';
  for(const l of lenses){
    const own=l.findings.filter(f=>!preexisting(f));
    lines.push('### '+l.lens);
    if(!own.length)lines.push('Sin hallazgos'+(l.findings.length?' del PR':'')+'. Evidencia: '+l.evidence.join('; '));
    for(const f of own)lines.push(item(f)+origin(f)+' Evidencia: '+f.evidence);
    lines.push('');
  }
  lines.push('Veredicto: **'+event+'**.','',
    'Prueba: sesión revisora distinta de la autora, sin escrituras en la misión, creada después del ticket, sobre este SHA exacto con CI verde y 4 lentes con evidencia. No prueba el modelo ni el contexto fresco de los subagentes (palabra del anfitrión).');
  // Pending items go last: a size cut never removes the verdict.
  const old=lenses.flatMap(l=>l.findings.filter(preexisting).map(f=>({...f,lens:l.lens})));
  if(old.length)lines.push('','### Pendientes preexistentes (no bloquean)',
    ...old.map(f=>item(f)+' Lente: '+f.lens+'. Evidencia: '+f.evidence+'. Prueba en la base: '+f.proof));
  const body=redactText(lines.join('\n'),envSecrets());
  return body.length>MAX_BODY?body.slice(0,MAX_BODY-40)+'\n\n[cuerpo recortado por tamaño]':body;
}

// Per-key FIFO lock inside one process. The map holds the tail of each key's
// chain; the last holder of a key deletes it, so idle keys never accumulate.
export function makeExclusive(){
  const locks=new Map();
  async function exclusive(key,fn){
    const before=locks.get(key)??Promise.resolve();
    let release;
    const mine=new Promise(r=>{release=r;});
    const chained=before.then(()=>mine);
    locks.set(key,chained);
    await before;
    try{return await fn();}
    finally{release();if(locks.get(key)===chained)locks.delete(key);}
  }
  return {exclusive,pending:()=>locks.size};
}
// Ronda de corrección: el último ticket FINALIZED de la misión, si pidió cambios.
export const correctionPrev=(db,missionId)=>{
  const t=db?.prepare("SELECT * FROM review_tickets WHERE mission_id=? AND state='FINALIZED' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(missionId);
  if(t?.verdict==='REQUEST_CHANGES')return t;
  if(t?.verdict==='APPROVE'&&remoteMission(db,missionId)?.codeUnits.includes('fix-threads-'+t.ticket_id.slice(0,8)))return t;
  return null;
};
export const latestIn=(db,missionId)=>db?.prepare('SELECT * FROM review_tickets WHERE mission_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(missionId)??null;
// events (opcional): {queue(db,{clientId,ticketId}), flush()} para avisar al monitor suscrito.
export function effectiveReviewRounds(reviewCount,tickets){
  const refundable=tickets.filter(t=>['EXPIRED','ABANDONED'].includes(t.state)&&
    t.verdict==null&&t.github_review_id==null&&!t.status_posted).length;
  return Math.max(0,reviewCount-Math.min(5,refundable));
}
export function createReview({github,reviewerGithub,config,checks,remoteWrite,remoteRead,transact,missionContext,events=null,
  // Espera y reloj del sondeo de checks de request(); los tests los inyectan para no dormir.
  pollSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),pollNow=Date.now,
  // Helper del runtime (src/remote.mjs) que renueva o retoma la unidad de código de la sesión autora.
  ensureAuthorUnit=null}){
  const {exclusive}=makeExclusive();
  const pageCache=new Map();
  // Lo que checks.start dijo al registrar un check (nota, fallback REPO_CI): request() lo repite en cada
  // CHECKS_PENDING de ese checkId. Solo en memoria y acotado; tras un reinicio queda missing/runs.
  const startInfo=new Map();
  const rememberStart=started=>{
    const info={...(started.note?{note:started.note}:{}),...(started.fallback?{fallback:started.fallback}:{})};
    if(startInfo.size>=200)startInfo.delete(startInfo.keys().next().value);
    startInfo.set(started.checkId,info);
    return info;
  };
  // Un ticket se nombra por su código ZR- (la conversación revisora manual) o
  // por su id (la ejecución que despertó con el aviso). El id no es una
  // credencial: cada tool comprueba después la sesión que lo usa.
  const ticketBy=(db,code)=>{
    const byId=typeof code==='string'&&TICKET_ID.test(code);
    if(!byId&&(typeof code!=='string'||!CODE.test(code)))fail('TICKET_NOT_FOUND','unknown ticket');
    const row=byId?db.prepare('SELECT * FROM review_tickets WHERE ticket_id=?').get(code)
      :db.prepare('SELECT * FROM review_tickets WHERE code_hash=?').get(hash(code));
    if(!row)fail('TICKET_NOT_FOUND','unknown ticket');
    return row;
  };
  const lensRows=(db,ticketId)=>db.prepare('SELECT lens_id,token,result FROM review_receipts WHERE review_id=?')
    .all(ticketId).map(r=>({lens:r.lens_id,hash:r.token,...JSON.parse(r.result)}));
  const hasBlocking=(db,ticketId)=>lensRows(db,ticketId).some(l=>blocking(l.findings));
  const sameShaBlocker=(db,missionId,sha)=>db.prepare('SELECT * FROM review_tickets WHERE mission_id=? AND sha=? AND operator_released=0')
    .all(missionId,sha).find(t=>t.verdict==='REQUEST_CHANGES'||hasBlocking(db,t.ticket_id))?.ticket_id??null;
  // Ronda efectiva vista desde los tickets (cada ticket emitido suma una; los vencidos sin veredicto se descuentan).
  const roundOf=(db,missionId)=>{
    const all=db.prepare('SELECT state,verdict,github_review_id,status_posted FROM review_tickets WHERE mission_id=?').all(missionId);
    return effectiveReviewRounds(all.length,all);
  };
  const roundsUsedIn=(db,mission)=>effectiveReviewRounds(mission.reviewCount,
    db.prepare('SELECT state,verdict,github_review_id,status_posted FROM review_tickets WHERE mission_id=?').all(mission.id));
  const reminders=(db,id)=>Math.trunc(Number(db.prepare('SELECT value FROM metadata WHERE key=?').get(REMIND_KEY+id)?.value))||0;
  const setReminders=(db,id,n)=>db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(REMIND_KEY+id,String(n));
  // Encola un aviso en la transacción actual; un fallo de la cola no deshace la transición del ticket.
  function queueSafe(db,label,args){
    db.exec('SAVEPOINT '+label);
    try{
      const n=events.queue(db,args);
      db.exec('RELEASE '+label);
      return n;
    }catch(error){
      if(!db.isTransaction)throw error;
      db.exec('ROLLBACK TO '+label);db.exec('RELEASE '+label);
      console.error(label.toUpperCase()+'_QUEUE_FAILED',error?.code??'UNKNOWN',args.ticketId);
      return 0;
    }
  }
  // Actividad de la revisora (claim, diff, lente, finalize): updated_at del ticket que tiene reclamado.
  // Se anota ANTES del barrido de la misma llamada, que si no soltaría un claim que acaba de dar señales de vida.
  const touch=(db,t,session)=>{
    if(t?.state==='CLAIMED'&&t.reviewer_session===session.sessionId)
      db.prepare('UPDATE review_tickets SET updated_at=? WHERE ticket_id=?').run(nowIso(),t.ticket_id);
  };
  const notClaimed=t=>fail('TICKET_NOT_CLAIMED','ticket is '+t.state+
    '; si está OPEN el claim se liberó por inactividad: llama zana_review_claim otra vez, relee el diff y finaliza; en otro estado, termina');
  // Barrido de tickets (cada minuto desde src/http.mjs y, perezoso, al entrar a cada tool de revisión).
  // Una transición terminal se graba en SQLite; las rondas efectivas se derivan de tickets.
  function expire(db,now=Date.now(),notify=true){
    const at=new Date(now).toISOString(),cutoff=new Date(now-config.claimTtlMinutes*60_000).toISOString();
    const extended=new Date(now+config.reviewRemindMinutes*60_000).toISOString();
    const activeMission=id=>db.prepare('SELECT lifecycle FROM active_mission WHERE slot=1 AND id=?').get(id)?.lifecycle==='ACTIVE';
    const wake=(t,label,n)=>events?queueSafe(db,label,{clientId:t.author_client,ticketId:t.ticket_id,reminder:n}):0;
    let expired=0,queued=0,released=0,reminded=0;
    // (a) Claim ocioso: la conversación revisora murió. La marca de actividad es updated_at del ticket
    // (claim, diff, lente y finalize la renuevan) y, si la sesión sigue llamando otras tools, su last_seen_at.
    // El ticket vuelve a OPEN sin gastar ronda y cualquier sesión revisora válida lo reclama: se borran las
    // páginas leídas y los lentes de ese claim. reviewer_session y claimed_at quedan como "último claim"
    // hasta el próximo, que los pisa: por eso el claim liberado se anota aparte (rememberPriorClaim), y así
    // la sesión liberada sigue en solo lectura sobre la misión (sessionReviews) y un monitor no pierde su
    // claim previo (reviewerMonitorStatus) aunque otra sesión tome el ticket. No se libera con un lente bloqueante
    // enviado (esperar no lava un BLOCKER/CRITICAL: sigue el camino de siempre, ABANDONED al vencer el
    // claim), con la misión inactiva ni con los avisos agotados.
    if(config.reviewClaimIdleMinutes>0){
      const idle=new Date(now-config.reviewClaimIdleMinutes*60_000).toISOString();
      const stuck=db.prepare("SELECT * FROM review_tickets t WHERE state='CLAIMED' AND updated_at<=? AND verdict IS NULL AND github_review_id IS NULL AND status_posted=0"+
        ' AND NOT EXISTS (SELECT 1 FROM remote_sessions s WHERE s.session_id=t.reviewer_session AND s.last_seen_at>?)').all(idle,idle);
      for(const t of stuck){
        const n=reminders(db,t.ticket_id);
        if(n>=MAX_REMINDERS||!activeMission(t.mission_id)||hasBlocking(db,t.ticket_id))continue;
        db.prepare("UPDATE review_tickets SET state='OPEN',expires_at=MAX(expires_at,?),updated_at=? WHERE ticket_id=?")
          .run(extended,at,t.ticket_id);
        rememberPriorClaim(db,t.reviewer_session,{ticketId:t.ticket_id,missionId:t.mission_id,claimedAt:t.claimed_at});
        db.prepare('UPDATE review_diff_pages SET read_at=NULL WHERE ticket_id=?').run(t.ticket_id);
        db.prepare('DELETE FROM review_receipts WHERE review_id=?').run(t.ticket_id);
        setReminders(db,t.ticket_id,n+1);
        writeAudit(db,{caller:{host:'zana-review',sessionId:t.reviewer_session},tool:'remote-ticket-release',missionId:t.mission_id,
          outcome:'RELEASED',args:{ticketId:t.ticket_id},
          detail:{previousState:'CLAIMED',sha:t.sha,idleMinutes:config.reviewClaimIdleMinutes,lastActivity:t.updated_at,reminder:n+1},category:'review'});
        released++;
        queued+=wake(t,'review_release_event',n+1);
      }
    }
    const due=db.prepare("SELECT * FROM review_tickets WHERE ((state='OPEN' AND expires_at<=?) OR (state IN ('CLAIMED','FINALIZING') AND claimed_at<=?))")
      .all(at,cutoff);
    for(const t of due){
      // (b) OPEN sin reclamar con la misión activa: en vez de vencer, se extiende y se vuelve a avisar
      // (el aviso anterior pudo perderse), hasta MAX_REMINDERS; agotados, EXPIRED como siempre.
      const n=t.state==='OPEN'?reminders(db,t.ticket_id):MAX_REMINDERS;
      if(n<MAX_REMINDERS&&activeMission(t.mission_id)){
        db.prepare('UPDATE review_tickets SET expires_at=?,updated_at=? WHERE ticket_id=?').run(extended,at,t.ticket_id);
        setReminders(db,t.ticket_id,n+1);
        reminded++;
        queued+=wake(t,'review_remind_event',n+1);
        continue;
      }
      const next=t.state==='OPEN'?'EXPIRED':'ABANDONED';
      if(!db.prepare("UPDATE review_tickets SET state=?,updated_at=? WHERE ticket_id=? AND state=?")
        .run(next,at,t.ticket_id,t.state).changes)continue;
      expired++;
      if(!notify||t.verdict!==null||t.github_review_id!==null||t.status_posted)continue;
      if(!activeMission(t.mission_id)||!events)continue;
      queued+=queueSafe(db,'review_expired_event',{clientId:t.author_client,ticketId:t.ticket_id,
        name:'zana.review.done',data:{ticketId:t.ticket_id,verdict:'EXPIRED'}});
    }
    // Los contadores solo sirven a tickets OPEN o CLAIMED: el de cualquier otro (vencido aquí, reemplazado
    // por un request nuevo, STALE_SHA, ABANDONED, FINALIZED o ya borrado) se limpia en cada barrido.
    // Rango por prefijo (usa la clave primaria): ';' es el carácter que sigue a ':'.
    db.prepare('DELETE FROM metadata WHERE key>=? AND key<? AND substr(key,'+(REMIND_KEY.length+1)+
      ") NOT IN (SELECT ticket_id FROM review_tickets WHERE state IN ('OPEN','CLAIMED'))").run(REMIND_KEY,REMIND_KEY.slice(0,-1)+';');
    // Encolar en la transacción actual; entregar al salir de ella, sin bloquear la tool.
    if(queued&&events)queueMicrotask(()=>{void events.flush().catch(error=>console.error('REVIEW_EXPIRED_EVENT_FLUSH_FAILED',error?.code??'UNKNOWN'));});
    return {expired,queued,released,reminded};
  }
  // Un lente ya validado (validateLens), tal como se guarda: un PREEXISTING sin prueba válida, o en
  // un archivo que el PR toca (o sin la lista de archivos, o truncada), queda como UNKNOWN: bloquea.
  // Lo usan zana_review_lens_submit y zana_review_finalize con lenses: las mismas reglas.
  const cleanLens=(t,{lens,findings,evidence})=>{
    const originDowngraded=[],touched=storedTouched(t.line_budget);
    const clean=findings.map((f,i)=>{
      const keep=f.origin!=='PREEXISTING'||(validProof(f.proof)&&!inTouchedFile(touched,f.location));
      if(!keep)originDowngraded.push(i);
      return {severity:f.severity,location:f.location,evidence:f.evidence,...(f.title?{title:f.title}:{}),
        origin:keep?f.origin:'UNKNOWN',...(f.proof!==undefined?{proof:f.proof}:{})};
    });
    return {lens,findings:clean,evidence,originDowngraded,hash:lensDigest({ticketId:t.ticket_id,sha:t.sha,lens,findings:clean,evidence})};
  };
  const saveLens=(db,t,l)=>db.prepare('INSERT INTO review_receipts(review_id,lens_id,token,result,created_at) VALUES(?,?,?,?,?)')
    .run(t.ticket_id,l.lens,l.hash,JSON.stringify({findings:l.findings,evidence:l.evidence,submittedAt:nowIso()}),nowIso());
  const missionLock=id=>'mission:'+id;
  // The authoritative publication check: still FINALIZING by this reviewer and
  // the current (latest, not superseded) ticket of its mission.
  const current=(db,t,session)=>{
    const row=db.prepare('SELECT * FROM review_tickets WHERE ticket_id=?').get(t.ticket_id);
    const latest=latestIn(db,t.mission_id);
    return row?.state==='FINALIZING'&&row.reviewer_session===session.sessionId&&latest?.ticket_id===row.ticket_id?row:null;
  };
  const superseded=(code,t,state)=>({ticket:code,state,published:false,ticketSha:t.sha,
    note:'This ticket was superseded or abandoned while finalizing; nothing was published. Ask the author for the current ticket.'});
  // Cache by repo:base:sha, so request() (which measures the diff before the
  // ticket exists) warms what claim() and diff() read.
  async function fetchPages(repo,base,sha){
    let diff,rawBytes;
    try{({text:diff,bytes:rawBytes}=await github.compareDiffMeasured(repo,base,sha));}
    catch(error){
      if(/response too large/.test(String(error?.message)))
        fail('DIFF_TOO_LARGE','el diff pasa los 2 MB que entrega GitHub y el tope es '+config.reviewMaxDiffBytes+'; divide el cambio en misiones secuenciales');
      // GitHub does not render a diff of more than 300 files (or too big): 406 or 422.
      if([406,422].includes(error?.status)&&(error.codes?.includes('too_large')||/diff exceeded/i.test(error.message)))
        fail('DIFF_TOO_LARGE','GitHub no entrega el diff (HTTP '+error.status+': más de 300 archivos o demasiado grande); divide el cambio en misiones secuenciales');
      throw error;
    }
    // bytes is the size GitHub sent, before redaction, so redaction cannot shrink it under the cap.
    const entry={key:repo+':'+base+':'+sha,pages:diffPages(diff),bytes:rawBytes};
    pageCache.set(entry.key,entry);
    if(pageCache.size>50)pageCache.delete(pageCache.keys().next().value);
    return entry;
  }
  async function loadPages(t){
    const ctx=await missionContext(t.mission_id,null,{allowInactive:true});
    return pageCache.get(t.repo+':'+ctx.base+':'+t.sha)??fetchPages(t.repo,ctx.base,t.sha);
  }
  // Record the manifest once; a later fetch must produce the same pages.
  async function ensureManifest(t){
    const entry=await loadPages(t),pages=entry.pages;
    return remoteWrite(db=>{
      const stored=db.prepare('SELECT page,sha256 FROM review_diff_pages WHERE ticket_id=? ORDER BY page').all(t.ticket_id);
      if(!stored.length){
        const put=db.prepare('INSERT INTO review_diff_pages(ticket_id,page,path,sha256,read_at) VALUES(?,?,?,?,NULL)');
        for(const p of pages)put.run(t.ticket_id,p.page,p.path,p.sha256);
      }else if(stored.length!==pages.length||stored.some((r,i)=>r.sha256!==pages[i].sha256)){
        pageCache.delete(entry.key);
        fail('DIFF_CHANGED','the diff of '+t.sha+' no longer matches the recorded manifest');
      }
      return entry;
    });
  }
  // Diff prevSha...sha de una ronda de corrección: líneas sin lockfiles, archivos fuera del PR
  // que no son tests (ambos nombres de un rename) y por qué no se pudo medir.
  async function measureCorrection(repo,prev,sha){
    let prLines=null;
    try{prLines=JSON.parse(prev.line_budget).lines;}catch{prLines=null;}
    const touched=storedTouched(prev.line_budget);
    const limit=Number.isSafeInteger(prLines)?correctionLimit(prLines):null;
    let files=null,error=null;
    try{files=await github.compareFiles(repo,prev.sha,sha);}catch(e){error='compare: '+String(e?.message??e).slice(0,200);}
    const lines=files?files.reduce((n,f)=>n+(excluded(f.filename)?0:f.additions+f.deletions),0):null;
    // Exacta: GitHub da la misma ruta en los dos lados. canonPath solo cierra '..' y caracteres de control.
    const allowed=new Set(touched??[]);
    const outOfScope=files&&touched?[...new Set(files.flatMap(f=>[f.filename,...(f.previousFilename?[f.previousFilename]:[])]))]
      .filter(p=>canonPath(p)===null||(!allowed.has(p)&&!isTestPath(p))):[];
    const unmeasured=error??(files.truncated?'el compare lista 300 archivos o más':null)??
      (['ahead','identical'].includes(files.status)?null:prev.sha+' no es ancestro del head (compare '+files.status+')')??
      (touched===null||limit===null?'el ticket '+prev.ticket_id+' no guardó los archivos y líneas del PR':null);
    return {forTicket:prev.ticket_id,fromSha:prev.sha,lines,limit,outOfScope,...(unmeasured?{unmeasured}:{})};
  }
  return {
    async expire(){
      const result=await remoteWrite(db=>expire(db,Date.now(),true));
      if(result.queued&&events)void events.flush();
      return result;
    },
    async request(missionId,session){
      const startedAt=pollNow();
      const ctx=await missionContext(missionId,session.sessionId,{write:true});
      const pull=await missionPull(github,ctx);
      if(!pull||pull.state!=='open')fail('NO_PULL_REQUEST','no hay un PR abierto de '+ctx.branch+' hacia '+ctx.base+
        ': abre el PR con create_pull_request (head '+ctx.branch+', base '+ctx.base+') y vuelve a llamar zana_review_request');
      if(pull.draft===true)fail('PULL_REQUEST_DRAFT','el PR #'+pull.number+' está en borrador: no se puede mergear y ZanaLLaima no puede cambiar ese estado; pídele al usuario que lo marque listo para revisión');
      const sha=String(pull.head?.sha??'');
      let verdict=await checks.verdict(ctx.repo,sha);
      // Vía rápida: el servidor inicia los checks del head (checks.start, sin duplicar su lógica)
      // y los espera un rato. Sin verde no hay ticket, y esa respuesta no gasta ronda de revisión.
      const again='vuelve a llamar zana_review_request';
      // El check más reciente de este SHA y desde cuándo se esperan checks sobre él (el primero registrado).
      const known=await remoteRead(db=>({
        checkId:db.prepare('SELECT check_id FROM remote_checks WHERE mission_id=? AND sha=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(missionId,sha)?.check_id??null,
        since:db.prepare('SELECT MIN(created_at) t FROM remote_checks WHERE mission_id=? AND sha=?').get(missionId,sha)?.t??null}));
      let checkId=known.checkId;
      if(verdict.state==='PENDING'&&!checkId){
        const started=await checks.start(missionId,session);
        const info=rememberStart(started);
        // La rama se movió entre leer el PR y despachar: los checks corren sobre el head nuevo.
        if(started.sha!==sha)return {ticket:null,state:'CHECKS_PENDING',checkId:started.checkId,sha:started.sha,retryAfterSeconds:20,...info,hint:again};
        checkId=started.checkId;
      }
      // Sondeo cada 5 s, hasta 30 s y nunca más allá del deadline de la tool menos un margen para medir y emitir.
      const pollEnd=Math.min(pollNow()+30_000,startedAt+config.toolDeadlineMs-10_000);
      for(let tries=0;tries<6&&verdict.state==='PENDING'&&pollNow()+5_000<=pollEnd;tries++){
        await pollSleep(5_000);
        verdict=await checks.verdict(ctx.repo,sha);
      }
      if(verdict.state==='PENDING'){
        const missing=verdict.missing??[];
        // Sin salida: hace más de STALL_MS que se esperan checks sobre este SHA y sigue sin ningún check run
        // (o solo falta el check requerido) y nada corriendo. Reintentar no cambia nada: hay que avisar. No
        // gasta ronda ni queda pegado: si después aparece un check, la próxima llamada sigue normal.
        if(known.since&&pollNow()-Date.parse(known.since)>STALL_MS){
          let idle=false;
          try{
            const exact=(await github.checkRuns(ctx.repo,sha)).filter(r=>!r.head_sha||r.head_sha===sha);
            idle=(exact.length===0||missing.length>0)&&!exact.some(r=>r.status!=='completed')&&
              !(await github.workflowRuns(ctx.repo,sha)).some(r=>r.head_sha===sha&&r.status!=='completed');
          }catch{idle=false;}
          if(idle)return {ticket:null,state:'CHECKS_STALLED',checkId,sha,missing,
            hint:'ningún check corrió sobre este SHA: el repo necesita un workflow que corra en pull_request o en zana/**'+
              (missing.length?', o falta el check requerido '+missing.join(', '):'')+'; avisa al usuario, no sigas reintentando'};
        }
        const info=startInfo.get(checkId)??{};
        const note=verdict.untested?UNTESTED_REASON:info.note;
        return {ticket:null,state:'CHECKS_PENDING',checkId,sha,retryAfterSeconds:20,runs:verdict.runs.length,
          ...(missing.length?{missing}:{}),...(info.fallback?{fallback:info.fallback}:{}),...(note?{note}:{}),hint:again};
      }
      if(verdict.state!=='SUCCESS'){
        // logTail de los jobs fallidos, tal como lo entrega checks.status; sin checkId, solo nombre y URL.
        const failures=checkId?(await checks.status(checkId)).failures:
          verdict.runs.filter(r=>r.status==='completed'&&!['success','neutral','skipped'].includes(r.conclusion))
            .map(r=>({name:r.name,url:r.url,logTail:['(sin log: ningún zana_checks_start registró este SHA; usa zana_checks_start y zana_checks_status)']}));
        return {ticket:null,state:'CHECKS_FAILED',checkId,sha,failures,
          hint:'lee logTail, corrige con un commit por job y '+again+'; si el mismo job falla dos veces, para y avisa al usuario'};
      }
      // Size limits before the ticket: the diff cap has no exception; the line
      // budget can only be raised with zana_budget_extend (user's yes).
      const measured=await fetchPages(ctx.repo,ctx.base,sha);
      const diffBytes=measured.bytes;
      // A rejected request does not keep its diff in the cache.
      const reject=(...args)=>{pageCache.delete(measured.key);fail(...args);};
      if(diffBytes>config.reviewMaxDiffBytes)
        reject('DIFF_TOO_LARGE','el diff pesa '+diffBytes+' bytes y el tope es '+config.reviewMaxDiffBytes+'; divide el cambio en misiones secuenciales');
      const files=await github.pullFiles(ctx.repo,pull.number);
      const budget=lineBudget(files,{limit:lineLimit(ctx,config),changedFiles:pull.changed_files});
      // The file list is read from the PR's current head: it must still be the
      // measured SHA before any budget answer, which would give another SHA's figures.
      const after=String((await github.pull(ctx.repo,pull.number))?.head?.sha??'');
      if(after!==sha)reject('HEAD_MOVED','el head del PR cambió de '+sha+' a '+after+' mientras se medía; vuelve a pedir el ticket');
      if(budget.changedFiles!==undefined&&budget.files<3000)
        reject('OVER_LINE_BUDGET','la lista de archivos de GitHub ('+budget.files+') no coincide con changed_files ('+budget.changedFiles+'); la medida está incompleta: vuelve a pedir el ticket o divide el cambio');
      if(budget.truncated)
        reject('OVER_LINE_BUDGET','el PR cambia más de 3000 archivos; no hay extensión posible: divide el cambio en misiones secuenciales');
      if(budget.over&&budget.lines>EXTEND_MAX)
        reject('OVER_LINE_BUDGET','el PR cambia '+budget.lines+' líneas (sin lockfiles) y la extensión máxima es '+EXTEND_MAX+'; divide el cambio en misiones secuenciales');
      if(budget.over)reject('OVER_LINE_BUDGET','el PR cambia '+budget.lines+' líneas (sin lockfiles) y el presupuesto es '+budget.limit+
        '; pregúntale al usuario si autoriza '+budget.lines+' líneas y, solo con su sí, llama zana_budget_extend');
      // Ronda de corrección: sin medida falla cerrado; solo la extensión 'correction' de
      // esta ronda (el sí del usuario a N líneas) levanta los tres rechazos.
      const prev=await remoteRead(db=>correctionPrev(db,missionId));
      const correction=prev?await measureCorrection(ctx.repo,prev,sha):null;
      if(correction){
        // El permiso cubre solo la medición que el usuario aprobó: este SHA, esos archivos, N ≤ limit.
        const g=ctx.lineBudgetExtension?.correction,n=correction.lines;
        correction.authorized=g?.forTicket===prev.ticket_id&&g.forSha===sha&&correction.outOfScope.every(p=>g.outOfScope?.includes(p))&&
          (!correction.unmeasured||g.unmeasured===true)&&(n===null||n<=g.limit);
        const pending={forTicket:prev.ticket_id,forSha:sha,outOfScope:correction.outOfScope,lines:n,unmeasured:Boolean(correction.unmeasured)};
        if(!correction.authorized&&(pending.unmeasured||pending.outOfScope.length||n>correction.limit))await remoteWrite(db=>
          db.prepare('UPDATE remote_missions SET line_budget_extension=? WHERE mission_id=?')
            .run(JSON.stringify({...remoteMission(db,missionId).lineBudgetExtension,pendingCorrection:pending}),missionId));
        // SHA y total de rutas al principio: el texto del error se corta a 300 caracteres.
        const at='en '+sha+' ('+correction.outOfScope.length+' rutas fuera)';
        const ask=what=>'; pregúntale al usuario si autoriza '+what+" y, solo con su sí, llama zana_budget_extend con scope 'correction', forSha y outOfScopeCount";
        const paths=correction.outOfScope.slice(0,10).map(p=>p.slice(0,200)).join(', ')+
          (correction.outOfScope.length>10?' (y '+(correction.outOfScope.length-10)+' más)':'');
        if(!correction.authorized&&correction.unmeasured)reject('CORRECTION_UNMEASURED',at+' no se puede medir la corrección desde '+prev.sha+
          ' ('+correction.unmeasured+')'+ask(n===null?'la ronda sin medir':n+' líneas'));
        if(!correction.authorized&&correction.outOfScope.length)reject('CORRECTION_OUT_OF_SCOPE',at+', '+n+' líneas: '+
          redactText(paths,[...envSecrets(),...github.secrets()])+'; solo se permiten los archivos del PR y tests'+ask(n+' líneas'));
        if(!correction.authorized&&n>correction.limit)reject('OVER_CORRECTION_BUDGET',at+' el cambio de corrección tiene '+n+
          ' líneas y el tope de esta ronda es '+correction.limit+ask(n+' líneas'));
      }
      const code=ticketCode(),ticketId=randomUUID();
      let expiresAt;
      let superseded=[],eventsQueued=0,completedUnits=[];
      // Lease vigente antes de completar: el helper del runtime lo renueva o retoma la unidad (corre
      // su propia transacción, por eso va fuera del lock). No arranca unidades PENDING.
      const ensured=ensureAuthorUnit?await ensureAuthorUnit(session,missionId,{tool:'zana_review_request',start:false}):null;
      // Superseding tickets and publishing a review are serialized per mission,
      // so a finalize never publishes for a ticket replaced meanwhile.
      await exclusive(missionLock(missionId),async()=>{
        // El head pudo moverse desde el veredicto de checks (otra escritura de la autora): se relee la rama
        // justo antes de completar la unidad y emitir, para no dar por verde ni revisar un SHA que ya no es el head.
        const head=await github.branchHead(ctx.repo,ctx.branch);
        if(head!==sha)reject('HEAD_MOVED','el head pasó de '+sha.slice(0,7)+' a '+String(head).slice(0,7)+'; vuelve a llamar zana_review_request');
        return transact((mission,txc)=>{
        const db=txc.db;
        if(!mission||mission.id!==missionId)fail('MISSION_NOT_ACTIVE','mission '+missionId+' is not the active mission');
        // Orden W3: la unidad de código queda completa (checks verdes sobre el head) antes del ticket.
        // Vía rápida: la completa el servidor en esta misma transacción; si el ticket no sale, nada cambia.
        const codeUnits=remoteMission(db,missionId).codeUnits;
        const running=mission.units.filter(u=>codeUnits.includes(u.id)&&u.status==='RUNNING');
        // vía rápida: ver ensureAuthorUnit (arriba ya renovó el lease propio o retomó la unidad sin lease
        // vigente). Aquí solo se completa lo que ESTA sesión tiene con lease vigente: nunca trabajo ajeno.
        const stuck=running.filter(u=>u.run.sessionId!==session.sessionId||!(Date.parse(u.run.expiresAt)>Date.now()));
        if(stuck.length)fail('UNIT_STILL_RUNNING',stuck.map(u=>u.id).join(', ')+' sigue RUNNING y esta sesión no la puede completar'+
          (ensured?.reason?' ('+ensured.reason+')':'')+': pide el ticket desde la conversación que la tiene o adopta la misión con zana_mission_adopt; '+
          'si su lease venció: zana_recover_expired → zana_unit_retry → zana_start_batch');
        for(const u of running)completeUnit(mission,u.id,u.run.token,{success:true,
          summary:'Completada por zana_review_request: checks verdes sobre '+sha.slice(0,7),
          evidence:[sha,...(checkId?[checkId]:[])]},u.run.leaseGeneration,null);
        completedUnits=running.map(u=>u.id);
        expire(db);
        if((correctionPrev(db,missionId)?.ticket_id??null)!==(prev?.ticket_id??null))
          fail('CORRECTION_UNMEASURED','la ronda de revisión cambió mientras se medía; vuelve a pedir el ticket');
        // Timestamps once the mission lock is held: tickets are ordered by creation.
        const at=Date.now();
        expiresAt=new Date(at+config.ticketTtlMinutes*60_000).toISOString();
        // Same SHA with requested changes (a REQUEST_CHANGES verdict or a
        // BLOCKER/CRITICAL lens, in ANY state: abandoned, expired, stale or
        // finalized): the code must change before another review. Waiting for
        // a TTL never releases it; only an explicit operator abandon does.
        const blocker=sameShaBlocker(db,missionId,sha);
        if(blocker)fail('CHANGES_REQUESTED_SAME_SHA','a review requested changes on '+sha+' (ticket '+blocker+'); push a change before asking for a new ticket');
        const cap=budgetOf(mission).maxReviewRounds;
        if(roundsUsedIn(db,mission)>=cap)fail('REVIEW_ROUNDS_EXHAUSTED','mission used its '+cap+' review rounds');
        // One live ticket per mission: older ones become STALE_SHA (other SHA) or ABANDONED (same SHA).
        superseded=db.prepare('SELECT ticket_id,sha FROM review_tickets WHERE mission_id=? AND '+LIVE).all(missionId);
        for(const old of superseded){
          db.prepare('UPDATE review_tickets SET state=?,updated_at=? WHERE ticket_id=?')
            .run(old.sha===sha?'ABANDONED':'STALE_SHA',nowIso(),old.ticket_id);
          clearReminders(db,old.ticket_id);
        }
        recordActivity(db,{sessionId:session.sessionId,clientId:session.clientId,missionId,kind:'REVIEW_REQUEST',tool:'zana_review_request'});
        db.prepare('INSERT INTO review_tickets(ticket_id,code_hash,mission_id,repo,pr_number,sha,author_session,author_client,created_at,expires_at,state,updated_at,line_budget) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(ticketId,hash(code),missionId,ctx.repo,pull.number,sha,session.sessionId,session.clientId??null,
            new Date(at).toISOString(),expiresAt,'OPEN',nowIso(),JSON.stringify({...budget,touched:touchedFiles(files)}));
        mission.reviewCount=(mission.reviewCount||0)+1;
        mission.revision++;
        // Aviso al monitor del mismo cliente, si está suscrito. Un fallo aquí no frena el ticket.
        try{eventsQueued=events?.queue(db,{clientId:session.clientId,ticketId})??0;}catch{eventsQueued=0;}
        return mission;
      });});
      if(eventsQueued)void events.flush();
      return {ticket:code,missionId,repo:ctx.repo,pullNumber:pull.number,sha,expiresAt,lineBudget:budget,diffBytes,
        ...(correction?{correction}:{}),
        superseded:superseded.map(x=>x.ticket_id),
        wake:{eventsQueued},
        message:'Revisa el ticket '+code+' con ZanaLLaima',
        instructions:(eventsQueued?'Se avisó al monitor suscrito para que una ejecución nueva reclame este ticket. Si no lo reclama, entrega':'Entrega')+
          ' este mensaje exacto al usuario para que lo pegue en una conversación NUEVA. Esta sesión no puede reclamarlo.',
        ...(completedUnits.length?{completedUnits}:{}),
        next:'La revisión corre en otra conversación o en el monitor revisor; esta sesión no la hace. Cuando termine: zana_merge si fue APPROVE, zana_correction_start si pidió cambios.'};
    },
    async claim(code,session){
      const claimed=await remoteWrite(db=>{
        const byCode=typeof code==='string'&&CODE.test(code);
        // El ticket que esta sesión ya tiene reclamado: el que nombra o, sin argumentos, el más antiguo de la misión activa.
        const held=()=>code===undefined?db.prepare("SELECT * FROM review_tickets WHERE state='CLAIMED' AND reviewer_session=?"+
          " AND mission_id IN (SELECT id FROM active_mission WHERE slot=1 AND lifecycle='ACTIVE') ORDER BY claimed_at LIMIT 1")
          .get(session.sessionId):ticketBy(db,code);
        const own=t=>t?.state==='CLAIMED'&&t.reviewer_session===session.sessionId;
        // La review FINALIZED anterior de la misma misión (regla de convergencia de zana-4r): su SHA y veredicto.
        const prior=t=>db.prepare("SELECT sha,verdict FROM review_tickets WHERE mission_id=? AND state='FINALIZED' AND ticket_id<>? ORDER BY created_at DESC, rowid DESC LIMIT 1")
          .get(t.mission_id,t.ticket_id)??null;
        touch(db,held(),session);
        expire(db);
        // Claim repetido de la MISMA sesión: la misma respuesta con already:true, no un error.
        const mine=held();
        if(own(mine))return {ticket:mine,already:true,round:roundOf(db,mine.mission_id),previous:prior(mine)};
        // Sin código: la ejecución que despertó con el aviso. Solo ve tickets
        // de su propio cliente OAuth; para cualquier otro, ese ticket no existe.
        const t=code===undefined?db.prepare("SELECT * FROM review_tickets WHERE state='OPEN' AND author_client=? AND author_session<>? ORDER BY created_at LIMIT 1")
          .get(session.clientId??'',session.sessionId):mine;
        // Nada pendiente no es un error: la ejecución que despertó termina sin inventar trabajo.
        if(!t)return {none:true};
        if(!byCode&&t.author_client!==session.clientId)return {error:['TICKET_NOT_FOUND','unknown ticket']};
        if(t.state==='EXPIRED')return {error:['TICKET_EXPIRED','ticket expired; pide a la sesión autora un ticket nuevo con zana_review_request']};
        if(t.state!=='OPEN')return {error:['TICKET_ALREADY_CLAIMED','ticket already used ('+t.state+
          '): otra sesión lo tiene o ya terminó; no lo revises aquí: llama zana_review_claim sin argumentos para tomar el ticket vigente de la cuenta, o termina']};
        if(t.author_session===session.sessionId)return {error:['AUTHOR_SESSION','the author session cannot claim its own ticket; '+NEW_REVIEWER]};
        // The reviewer's OAuth client must differ from the requester's and from
        // every client that acted on the mission (creator, unit holders, writers).
        if(config.distinctReviewerClient&&(t.author_client===session.clientId||missionClients(db,t.mission_id).includes(session.clientId)))
          return {error:['SAME_CLIENT','ZANA_DISTINCT_REVIEWER_CLIENT requires another registered OAuth client than any client that acted on the mission']};
        if(sessionWrote(db,session.sessionId,t.mission_id))
          return {error:['SESSION_WROTE','this session wrote in mission '+t.mission_id+'; '+NEW_REVIEWER]};
        if(sessionIsWriter(db,session.sessionId))
          return {error:['SESSION_WROTE_ELSEWHERE','esta sesión escribió con ZanaLLaima; '+NEW_REVIEWER]};
        const me=sessionRow(db,session.sessionId);
        if(!me)return {error:['SESSION_UNKNOWN','session not registered']};
        // El monitor permanente reutiliza conversación: si NUNCA escribió ni
        // fue autora de ninguna misión/ticket, no arrastra contexto autoral.
        if(Date.parse(me.created_at)<=Date.parse(t.created_at)&&!sessionIsPureReviewer(db,session.sessionId))
          return {error:['SESSION_PREDATES_TICKET','this session was created before the ticket; '+NEW_REVIEWER]};
        // Este claim pisa reviewer_session: si el ticket venía de un claim liberado de OTRA sesión, esa
        // sesión queda anotada (expire ya lo hizo al liberar; aquí cubre un ticket liberado por otra vía).
        if(t.reviewer_session&&t.reviewer_session!==session.sessionId)
          rememberPriorClaim(db,t.reviewer_session,{ticketId:t.ticket_id,missionId:t.mission_id,claimedAt:t.claimed_at});
        db.prepare("UPDATE review_tickets SET state='CLAIMED',reviewer_session=?,claimed_at=?,updated_at=? WHERE ticket_id=?")
          .run(session.sessionId,nowIso(),nowIso(),t.ticket_id);
        return {ticket:t,round:roundOf(db,t.mission_id),previous:prior(t)};
      });
      if(claimed.error)fail(...claimed.error);
      if(claimed.none)return {claimed:false,reason:'NO_PENDING_REVIEW',hint:'no hay tickets abiertos; termina sin inventar trabajo'};
      const t=claimed.ticket;
      const ctx=await missionContext(t.mission_id,null,{allowInactive:true});
      let manifest=null,manifestError=null,diffBytes=null;
      try{const entry=await ensureManifest(t);manifest=diffManifest(entry.pages);diffBytes=entry.bytes;}
      catch(error){manifestError=String(error?.message??error).slice(0,300);}
      // Measured at request time on the ticket SHA (the live head may have moved since).
      // A corrupt stored value must not burn an already CLAIMED ticket.
      let budget=null;
      try{budget=t.line_budget?JSON.parse(t.line_budget):null;}catch{budget={error:'UNREADABLE'};}
      if(budget)delete budget.touched;
      // El ticket ya quedó CLAIMED: una lectura de checks que falla no revienta el claim (el reintento
      // devuelve este mismo claim con already:true y finalize vuelve a leer los checks de todos modos).
      const verdict=await Promise.resolve().then(()=>checks.verdict(t.repo,t.sha))
        .catch(error=>({state:'UNKNOWN',error:String(error).slice(0,200)}));
      // The merge-base is a reading aid for PREEXISTING proofs; without it the claim still works.
      const baseSha=await github.mergeBase(t.repo,ctx.base,t.sha).catch(()=>null);
      // Quien reclamó sin el código sigue con el id del ticket en las demás tools.
      // Al retomar un claim: qué falta, para no releer ni reenviar lo ya hecho.
      const progress=claimed.already?await remoteRead(db=>({
        unread:db.prepare('SELECT page FROM review_diff_pages WHERE ticket_id=? AND read_at IS NULL ORDER BY page').all(t.ticket_id).map(r=>r.page),
        submitted:lensRows(db,t.ticket_id).map(l=>l.lens)})):null;
      return {ticket:code!==undefined&&CODE.test(code)?code:t.ticket_id,ticketId:t.ticket_id,state:'CLAIMED',...(progress?{already:true,progress}:{}),
        missionId:t.mission_id,repo:t.repo,pullNumber:t.pr_number,sha:t.sha,base:ctx.base,baseSha,round:claimed.round,
        // Solo si la misión ya tuvo una review finalizada: contra ese commit se compara desde la ronda 2.
        ...(claimed.previous?{previousSha:claimed.previous.sha,previousVerdict:claimed.previous.verdict}:{}),
        spec:{objective:ctx.objective,units:ctx.units},diffManifest:manifest,diffBytes,lineBudget:budget,
        ...(manifestError?{diffManifestError:manifestError+'; zana_review_diff retries'}:{}),checks:verdict,
        lenses:LENSES,skill:'zana-4r',procedure:claimProcedure(config.reviewClaimIdleMinutes)};
    },
    // Con `page`, una página. Con `pages` (lista, sin `page`), varias páginas chicas en una llamada:
    // en orden, las que caben en DIFF_PAGE_BYTES (siempre la primera); el resto vuelve en `deferred`.
    async diff({ticket:code,page,pages:many},session){
      const asked=many===undefined?[page]:many;
      if((page!==undefined&&many!==undefined)||!Array.isArray(asked)||!asked.length||asked.length>50||asked.some(n=>!Number.isSafeInteger(n)||n<0))
        fail('INVALID_PAGE','page must be an integer >= 0; o pages: lista de 1 a 50 páginas, sin page');
      const t=await remoteWrite(db=>{touch(db,ticketBy(db,code),session);expire(db);return ticketBy(db,code);});
      if(t.state!=='CLAIMED')notClaimed(t);
      if(t.reviewer_session!==session.sessionId)fail('NOT_REVIEWER','only the session that claimed the ticket may read its diff');
      const {pages}=await ensureManifest(t);
      const list=[...new Set(asked)],beyond=list.find(n=>n>=pages.length);
      if(beyond!==undefined)fail('INVALID_PAGE','page '+beyond+' does not exist (total '+pages.length+')');
      const take=[];
      for(let k=0,bytes=0;k<list.length;k++){
        bytes+=Buffer.byteLength(pages[list[k]].text);
        if(k&&bytes>DIFF_PAGE_BYTES)break;
        take.push(list[k]);
      }
      const remaining=await remoteWrite(db=>{
        // El claim pudo liberarse, o tomarlo otra sesión, mientras se leía el diff de GitHub: las páginas
        // se marcan leídas (y se entregan) solo si esta sesión sigue teniendo el ticket CLAIMED.
        if(!db.prepare("SELECT 1 FROM review_tickets WHERE ticket_id=? AND state='CLAIMED' AND reviewer_session=?").get(t.ticket_id,session.sessionId)){
          const now=ticketBy(db,code);
          if(now.state!=='CLAIMED')notClaimed(now);
          fail('NOT_REVIEWER','only the session that claimed the ticket may read its diff');
        }
        for(const n of take)db.prepare('UPDATE review_diff_pages SET read_at=COALESCE(read_at,?) WHERE ticket_id=? AND page=?').run(nowIso(),t.ticket_id,n);
        return db.prepare('SELECT page FROM review_diff_pages WHERE ticket_id=? AND read_at IS NULL ORDER BY page').all(t.ticket_id).map(r=>r.page);
      });
      const view=n=>({page:n,path:pages[n].path,part:pages[n].part,parts:pages[n].parts,sha256:pages[n].sha256,text:pages[n].text});
      return {ticket:code,...(many===undefined?view(page):{pages:take.map(view),deferred:list.slice(take.length)}),
        unread:remaining,manifest:diffManifest(pages)};
    },
    async lensSubmit({ticket:code,lens,findings,evidence},session){
      validateLens(lens,findings,evidence);
      return remoteWrite(db=>{
        touch(db,ticketBy(db,code),session);
        expire(db);
        const t=ticketBy(db,code);
        if(t.state!=='CLAIMED')notClaimed(t);
        if(t.reviewer_session!==session.sessionId)fail('NOT_REVIEWER','only the session that claimed the ticket may submit lenses');
        if(db.prepare('SELECT 1 FROM review_receipts WHERE review_id=? AND lens_id=?').get(t.ticket_id,lens))
          fail('LENS_ALREADY_SUBMITTED','lens '+lens+' was already submitted');
        const stored=cleanLens(t,{lens,findings,evidence});
        saveLens(db,t,stored);
        const done=db.prepare('SELECT lens_id FROM review_receipts WHERE review_id=?').all(t.ticket_id).map(r=>r.lens_id);
        return {ticket:code,lens,hash:stored.hash,blocking:blocking(stored.findings),originDowngraded:stored.originDowngraded,submitted:done,
          remaining:LENSES.filter(l=>!done.includes(l))};
      });
    },
    async finalize({ticket:code,execution,lenses:sent=[]},session){
      if(!EXECUTIONS.includes(execution))fail('INVALID_EXECUTION','execution must be '+EXECUTIONS.join(' or '));
      // Lentes en la misma llamada (opcional): las mismas reglas de zana_review_lens_submit, validadas antes de tocar nada.
      if(!Array.isArray(sent)||sent.length>LENSES.length||new Set(sent.map(l=>l?.lens)).size!==sent.length)
        fail('INVALID_LENSES','lenses es una lista de hasta '+LENSES.length+' lentes distintos {lens,findings,evidence}');
      for(const l of sent)validateLens(l?.lens,l?.findings,l?.evidence);
      if(!reviewerGithub.configured)fail('REVIEWER_TOKEN_MISSING','ZANA_REVIEWER_TOKEN is not set on the server');
      if(!config.reviewerLogin)fail('REVIEWER_LOGIN_MISSING','ZANA_REVIEWER_LOGIN is not set on the server');
      const mid=await remoteWrite(db=>ticketBy(db,code).mission_id);
      return exclusive(missionLock(mid),async()=>{
        const {t,lenses,unread,missing,originDowngraded}=await remoteWrite(db=>{
          touch(db,ticketBy(db,code),session);
          expire(db);
          const row=ticketBy(db,code);
          const pages=db.prepare('SELECT page,read_at FROM review_diff_pages WHERE ticket_id=?').all(row.ticket_id);
          const unread=pages.length?pages.filter(p=>!p.read_at).map(p=>p.page):null;
          const stored=lensRows(db,row.ticket_id),originDowngraded={};
          // Solo la sesión que tiene el ticket CLAIMED agrega lentes; en un reintento (FINALIZING o
          // FINALIZED) valen los ya guardados.
          const fresh=row.state==='CLAIMED'&&row.reviewer_session===session.sessionId?sent.map(l=>cleanLens(row,l)):[];
          for(const l of fresh){
            // Reenviar el mismo lente no duplica; un lente ya enviado no se cambia.
            const old=stored.find(x=>x.lens===l.lens);
            if(old&&old.hash!==l.hash)fail('LENS_ALREADY_SUBMITTED','lens '+l.lens+' ya se envió con otro contenido: quítalo de lenses y vuelve a llamar zana_review_finalize');
            if(l.originDowngraded.length)originDowngraded[l.lens]=l.originDowngraded;
          }
          const add=fresh.filter(l=>!stored.some(x=>x.lens===l.lens));
          const missing=LENSES.filter(l=>![...stored,...add].some(x=>x.lens===l));
          // Todo o nada: los lentes de esta llamada se guardan solo si con ellos se puede finalizar
          // (los 4 entre lo enviado antes y lo de ahora, y el diff leído completo).
          if(add.length&&!missing.length&&unread?.length===0)for(const l of add)saveLens(db,row,l);
          return {t:row,lenses:lensRows(db,row.ticket_id),unread,missing,originDowngraded};
        });
        if(t.state==='FINALIZED')return {ticket:code,state:'FINALIZED',verdict:t.verdict,githubReviewId:t.github_review_id,published:true};
        if(!['CLAIMED','FINALIZING'].includes(t.state))notClaimed(t);
        if(t.reviewer_session!==session.sessionId)fail('NOT_REVIEWER','only the session that claimed the ticket may finalize');
        if(missing.length)fail('LENSES_INCOMPLETE','faltan '+missing.join(', ')+'; envíalos en lenses');
        const again=' y repite esta llamada (los lenses de una llamada rechazada no se guardan)';
        if(unread===null)fail('DIFF_NOT_FULLY_READ','no diff manifest recorded; read the diff with zana_review_diff'+again);
        if(unread.length)fail('DIFF_NOT_FULLY_READ','unread diff pages: '+unread.join(', ')+'; léelas con zana_review_diff'+again);
        const pull=await github.pull(t.repo,t.pr_number);
        const head=String(pull?.head?.sha??'');
        if(head!==t.sha&&t.github_review_id===null){
          await remoteWrite(db=>{
            db.prepare("UPDATE review_tickets SET state='STALE_SHA',updated_at=? WHERE ticket_id=?").run(nowIso(),t.ticket_id);
            clearReminders(db,t.ticket_id);
          });
          return {ticket:code,state:'STALE_SHA',published:false,ticketSha:t.sha,headSha:head,
            note:'The pull request head changed; nothing was published. Ask the author for a new ticket.'};
        }
        const verdict=await checks.verdict(t.repo,t.sha);
        if(verdict.state!=='SUCCESS')fail('CHECKS_NOT_GREEN','checks on '+t.sha+' are '+verdict.state+why(verdict)+'; nothing was published');
        const ordered=LENSES.map(l=>lenses.find(x=>x.lens===l));
        const event=ordered.some(l=>blocking(l.findings))?'REQUEST_CHANGES':'APPROVE';
        const moved=await remoteWrite(db=>{
          expire(db);
          if(latestIn(db,t.mission_id)?.ticket_id!==t.ticket_id)return 0;
          return db.prepare("UPDATE review_tickets SET state='FINALIZING',execution=?,verdict=?,updated_at=? WHERE ticket_id=? AND state IN ('CLAIMED','FINALIZING') AND reviewer_session=?")
            .run(execution,event,nowIso(),t.ticket_id,session.sessionId).changes;
        });
        if(!moved)return superseded(code,t,(await remoteRead(db=>db.prepare('SELECT state FROM review_tickets WHERE ticket_id=?').get(t.ticket_id)))?.state??'UNKNOWN');
        // Something outside this process (TTL expiry, operator) may still
        // change the ticket while GitHub answers: revalidate right before each
        // publication, and make every later state change conditional.
        const stillCurrent=()=>remoteWrite(db=>{expire(db);return current(db,t,session);});
        const inconsistent=async what=>{
          const now=await remoteRead(db=>db.prepare('SELECT state,github_review_id FROM review_tickets WHERE ticket_id=?').get(t.ticket_id));
          await remoteWrite(db=>writeAudit(db,{caller:{host:'zana-review',sessionId:session.sessionId},tool:'zana_review_finalize',
            missionId:t.mission_id,outcome:'INCONSISTENT',args:{ticketId:t.ticket_id},
            detail:{published:what,state:now?.state??null,githubReviewId:now?.github_review_id??null,sha:t.sha},category:'review'}));
          return {...superseded(code,t,now?.state??'UNKNOWN'),published:what.includes('review'),inconsistent:true,
            note:'The ticket stopped being current while GitHub published its review; it was recorded as an inconsistency and does not count for the merge.'};
        };
        let reviewId=t.github_review_id,reviewUrl=null,adopted=false;
        if(reviewId===null){
          // A lost response must not publish twice: adopt our own review of this commit with this ticket's marker.
          const marker='<!-- zana-ticket:'+t.ticket_id+' -->';
          const existing=(await reviewerGithub.pullReviews(t.repo,t.pr_number)).find(r=>
            config.reviewerLogin&&String(r?.user?.login??'').toLowerCase()===config.reviewerLogin.toLowerCase()&&
            r?.commit_id===t.sha&&String(r?.body??'').includes(marker));
          if(existing){reviewId=Number(existing.id);reviewUrl=existing.html_url??null;adopted=true;}
          else{
            if(!await stillCurrent())return superseded(code,t,(await remoteRead(db=>db.prepare('SELECT state FROM review_tickets WHERE ticket_id=?').get(t.ticket_id)))?.state??'UNKNOWN');
            const review=await reviewerGithub.createReview(t.repo,t.pr_number,{commitId:t.sha,event,
              body:reviewBody({code,ticket:t,lenses:ordered,execution,event})});
            reviewId=Number(review?.id);reviewUrl=review?.html_url??null;
          }
          // The review id is a fact even if the ticket stopped being current.
          await remoteWrite(db=>db.prepare('UPDATE review_tickets SET github_review_id=?,updated_at=? WHERE ticket_id=?')
            .run(reviewId,nowIso(),t.ticket_id));
        }
        const statusState=event==='APPROVE'?'success':'failure';
        if(!await stillCurrent())return inconsistent(['review']);
        if(!t.status_posted){
          await reviewerGithub.createStatus(t.repo,t.sha,{state:statusState,
            description:'ZanaLLaima 4R '+event+' (ticket '+code.slice(0,7)+'…)'});
        }
        const archived={ticket:code,ticketId:t.ticket_id,missionId:t.mission_id,repo:t.repo,pullNumber:t.pr_number,
          sha:t.sha,event,execution,githubReviewId:reviewId,lenses:ordered.map(l=>({lens:l.lens,hash:l.hash,
            findings:l.findings,evidence:l.evidence})),finalizedAt:nowIso(),authorSession:t.author_session,
          reviewerSession:t.reviewer_session};
        const done=await remoteWrite(db=>{
          const changed=db.prepare("UPDATE review_tickets SET state='FINALIZED',status_posted=1,finalized_at=?,updated_at=? WHERE ticket_id=? AND state='FINALIZING' AND reviewer_session=?")
            .run(nowIso(),nowIso(),t.ticket_id,session.sessionId).changes;
          if(changed&&events)try{
            db.exec('SAVEPOINT review_done_event');
            events.queue(db,{clientId:t.author_client,ticketId:t.ticket_id,name:'zana.review.done',data:{ticketId:t.ticket_id,verdict:event}});
            db.exec('RELEASE review_done_event');
          }catch(error){
            if(!db.isTransaction)throw error;
            db.exec('ROLLBACK TO review_done_event');db.exec('RELEASE review_done_event');
          }
          if(changed)db.prepare('INSERT OR IGNORE INTO review_archive(mission_id,review_id,content,created_at) VALUES(?,?,?,?)')
            .run(t.mission_id,t.ticket_id,JSON.stringify(archived),nowIso());
          clearReminders(db,t.ticket_id);
          return changed;
        });
        if(!done)return inconsistent(['review','zana/4r']);
        if(events)void events.flush();
        return {ticket:code,state:'FINALIZED',published:true,event,githubReviewId:reviewId,reviewUrl,adoptedExistingReview:adopted,
          status:{context:'zana/4r',state:statusState},sha:t.sha,lensHashes:Object.fromEntries(ordered.map(l=>[l.lens,l.hash])),
          // PREEXISTING de los lenses de esta llamada que el servidor guardó como UNKNOWN (índices por lente).
          ...(Object.keys(originDowngraded).length?{originDowngraded}:{})};
      });
    },
    // Live tickets (after expiry) whose submitted lenses carry a non-PREEXISTING BLOCKER or CRITICAL.
    async openBlocking(missionId){
      return remoteWrite(db=>{
        expire(db);
        const rows=db.prepare('SELECT ticket_id FROM review_tickets WHERE mission_id=? AND '+LIVE).all(missionId);
        return rows.filter(r=>hasBlocking(db,r.ticket_id)).map(r=>r.ticket_id);
      });
    },
    // Latest ticket of the mission (for zana_correction_start). latestIn()
    // reads it inside the caller's transaction.
    latest:missionId=>remoteRead(db=>latestIn(db,missionId)),
    // zana_merge runs under the same per-mission lock as request/finalize.
    withMissionLock:(missionId,fn)=>exclusive(missionLock(missionId),fn),
    latestIn,
    roundsUsedIn,
    expireIn:db=>expire(db),
    // Operator: list tickets and abandon one by id (audited by the caller).
    async list(missionId=null){
      return remoteWrite(db=>{
        expire(db);
        const rows=missionId?db.prepare('SELECT * FROM review_tickets WHERE mission_id=? ORDER BY created_at DESC').all(missionId)
          :db.prepare('SELECT * FROM review_tickets ORDER BY created_at DESC LIMIT 200').all();
        return rows.map(r=>({ticketId:r.ticket_id,missionId:r.mission_id,pullNumber:r.pr_number,sha:r.sha,state:r.state,
          verdict:r.verdict,createdAt:r.created_at,claimedAt:r.claimed_at,blocking:hasBlocking(db,r.ticket_id),
          releasedByOperator:Boolean(r.operator_released)}));
      });
    },
    async abandon(ticketId,caller){
      return remoteWrite(db=>{
        const t=db.prepare('SELECT * FROM review_tickets WHERE ticket_id=?').get(ticketId);
        if(!t)fail('TICKET_NOT_FOUND','unknown ticket id '+ticketId);
        // A finalized review stays; any other ticket is abandoned AND released,
        // so its blockers no longer stop a new review of the same SHA.
        if(t.state==='FINALIZED')fail('TICKET_TERMINAL','a finalized review cannot be abandoned');
        if(t.operator_released)fail('TICKET_TERMINAL','ticket was already released by the operator');
        // A review already on GitHub is a fact: abandoning would hide it.
        if(t.github_review_id!==null)fail('TICKET_TERMINAL','ticket already published GitHub review '+t.github_review_id);
        db.prepare("UPDATE review_tickets SET state='ABANDONED',operator_released=1,updated_at=? WHERE ticket_id=?").run(nowIso(),ticketId);
        clearReminders(db,ticketId);
        writeAudit(db,{caller,tool:'remote-ticket-abandon',missionId:t.mission_id,outcome:'ABANDONED',
          args:{ticketId},detail:{previousState:t.state,sha:t.sha,released:true},category:'operator'});
        return {ticketId,previousState:t.state,state:'ABANDONED',released:true};
      });
    },
  };
}
