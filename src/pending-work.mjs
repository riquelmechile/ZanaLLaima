// "¿Qué hay pendiente?" en una sola lectura. Un aviso de monitor puede perderse
// (suscripción vencida, anfitrión caído, tarea borrada): esta función arma, desde
// la base, lo que está esperando a un cliente OAuth, para que cualquier
// conversación se ponga al día con zana_session_status. Es de solo lectura y
// devuelve solo punteros (ids, repo, número de PR, veredicto, nombres de evento):
// nunca texto del modelo, URLs ni secretos. Un puntero no concede nada: la tool
// que se llame después vuelve a pasar sus reglas de siempre.
import {validateRun,readyMilestones} from './project-orchestrator.mjs';

export const MAX_PENDING=20;
// Una corrida terminada queda en READY_TO_DELIVER para siempre: se muestra solo
// mientras es reciente, lo mismo que dura un aviso guardado.
const DELIVERY_WINDOW_MS=7*86_400_000;
const WORKING=['RUNNING','PENDING'];
const codeUnits=row=>{try{const v=JSON.parse(row?.code_units??'[]');return Array.isArray(v)?v:[];}catch{return [];}};

// db: conexión de lectura. mission: la misión del slot (o null). now: ms.
// eventNamesMissing: eventos del catálogo sin suscripción de este cliente.
export function pendingWork(db,{clientId,mission=null,now=Date.now(),eventNamesMissing=[]}={}){
  const items=[];
  if(typeof clientId!=='string'||!clientId)return items;
  // 1. Tickets abiertos y vigentes de este cliente: falta que una conversación revisora los reclame.
  for(const t of db.prepare("SELECT ticket_id,repo,pr_number,mission_id FROM review_tickets WHERE state='OPEN' AND author_client=? AND expires_at>? ORDER BY created_at,rowid")
    .all(clientId,new Date(now).toISOString()))
    items.push({kind:'REVIEW_READY',ticketId:t.ticket_id,repo:t.repo,prNumber:t.pr_number,missionId:t.mission_id});
  if(mission){
    const remote=db.prepare('SELECT repo,branch,code_units FROM remote_missions WHERE mission_id=?').get(mission.id);
    const clients=db.prepare('SELECT DISTINCT client_id FROM remote_activity WHERE mission_id=? AND client_id IS NOT NULL').all(mission.id).map(r=>r.client_id);
    // Sin actividad con cliente (podada, o misión sin registro remoto) no se puede determinar de quién es
    // la misión del slot: se avisa solo que el slot está ocupado, sin veredicto, PR, repo, rama ni estado.
    if(!clients.length)items.push({kind:'MISSION_ACTIVE',missionId:mission.id});
    // La misión del slot, si es de este cliente.
    else if(clients.includes(clientId)){
      const status=mission.status||'ACTIVE',code=codeUnits(remote);
      const last=db.prepare('SELECT state,verdict,pr_number FROM review_tickets WHERE mission_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(mission.id);
      // 2. La revisión terminó y nadie retomó: sin unidad de código corriendo ni por correr.
      if(status==='ACTIVE'&&last?.state==='FINALIZED'&&!mission.units.some(u=>code.includes(u.id)&&WORKING.includes(u.status)))
        items.push({kind:'REVIEW_DONE',missionId:mission.id,verdict:last.verdict,prNumber:last.pr_number});
      // 3. La misión que ocupa el único slot.
      items.push({kind:'MISSION_ACTIVE',missionId:mission.id,repo:remote?.repo??null,branch:remote?.branch??null,status});
    }
  }
  // 4. Corridas de proyecto de este cliente: hitos listos o proyecto listo para entregar.
  for(const row of db.prepare("SELECT value FROM metadata WHERE key LIKE 'zana:run:%' ORDER BY key").all()){
    let run;
    // Una corrida que no se puede leer no esconde lo pendiente de las demás.
    try{run=validateRun(JSON.parse(row.value));}catch{continue;}
    if(run.ownerClient!==clientId)continue;
    if(run.status==='READY_TO_DELIVER'){
      if(now-Date.parse(run.updatedAt)<DELIVERY_WINDOW_MS)items.push({kind:'READY_TO_DELIVER',repo:run.repo});
    }else for(const m of readyMilestones(run))items.push({kind:'MILESTONE_READY',repo:run.repo,milestoneId:m.id});
  }
  // 5. Monitores sin suscripción: esos avisos no despiertan a nadie.
  const missing=Array.isArray(eventNamesMissing)?eventNamesMissing.filter(name=>typeof name==='string'):[];
  if(missing.length)items.push({kind:'MONITORS_MISSING',events:missing});
  return items.slice(0,MAX_PENDING);
}

const HINTS={
  REVIEW_READY:i=>'Revisión lista: abre una conversación revisora nueva y reclama con zana_review_claim({ticket:"'+i.ticketId+'"}).',
  REVIEW_DONE:i=>i.verdict==='APPROVE'
    ?'Revisión aprobada: zana_merge({missionId:"'+i.missionId+'"}) si el usuario o el plan aprobado lo autoriza.'
    :'La revisión pidió cambios: zana_correction_start, corrige y pide un ticket nuevo con zana_review_request.',
  // Sin status: no se pudo determinar de quién es la misión; el hint es el mismo de una misión activa.
  MISSION_ACTIVE:i=>i.status===undefined||i.status==='ACTIVE'
    ?'Hay una misión en el slot: zana_mission_status; desde una conversación nueva, antes zana_mission_adopt.'
    :'La misión del slot está '+i.status+': zana_mission_archive libera el slot.',
  MILESTONE_READY:i=>'Hito listo: zana_mission_init con milestone {id:"'+i.milestoneId+'"} en '+i.repo+'.',
  READY_TO_DELIVER:i=>'Proyecto listo para entregar: zana_project_delivery_status({repo:"'+i.repo+'"}).',
  MONITORS_MISSING:()=>'Faltan monitores: suscribe los eventos de pending con events/subscribe; mientras tanto zana_session_status muestra lo pendiente.',
};
// Qué tool llamar para el primer ítem (≤200 caracteres); null si no hay nada pendiente.
export function pendingHint(items){
  const first=Array.isArray(items)?items[0]:null;
  return first&&HINTS[first.kind]?HINTS[first.kind](first).slice(0,200):null;
}
