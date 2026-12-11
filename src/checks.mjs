// Checks in GitHub Actions (the only evidence, whatever the host can run).
// checksStart dispatches the checks workflow on the head of the mission branch,
// or associates the runs that SHA already has, and returns a checkId bound to
// that SHA without blocking. checksStatus reads the check runs of that exact SHA; on failure it
// returns the redacted tail of the failed job logs.
import {randomUUID} from 'node:crypto';
import {createDeadline,LOG_BUDGET_MS,TOOL_DEADLINE_MS} from './deadline.mjs';
import {checksForRepo} from './checks-policy.mjs';

const OK=new Set(['success','neutral','skipped']);
const MAX_FAILED_LOGS=3;
// Espera en el servidor (status con waitSeconds): mientras el estado sea
// PENDING se re-consulta cada POLL_MS. La espera termina WAIT_MARGIN_MS antes
// del deadline de la tool y, con espera, las lecturas se cortan WAIT_SAFETY_MS
// antes de ese deadline para responder `partial` en vez de TOOL_DEADLINE.
export const MAX_WAIT_SECONDS=40;
const POLL_MS=5_000,WAIT_MARGIN_MS=5_000,WAIT_SAFETY_MS=1_000;
const realSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const shortCause=error=>String(error?.message??error).replace(/\s+/g,' ').slice(0,140);
// Versión corta para los errores (clean corta en 300 caracteres).
export const UNTESTED_REASON='solo checks saltados, ninguno lo probó todavía';
const UNTESTED_NOTE='Solo hay checks saltados o neutros sobre este SHA: ninguno lo probó todavía. Si acabas de llamar zana_checks_start, vuelve a consultar; no hagas un commit de corrección por esto.';

// SUCCESS only with at least one success, every relevant run completed and
// none failed. Required names, when configured, must all be present. Si solo
// hay checks saltados o neutros, nadie probó el SHA: es PENDING con una nota,
// no FAILURE (el CI propio del repo, saltado en zana/**, aparece antes que la
// corrida real).
export function evaluateRuns(runs,sha,required=[]){
  const exact=runs.filter(r=>!r.head_sha||r.head_sha===sha);
  const relevant=required.length?exact.filter(r=>required.includes(r.name)):exact;
  const missing=required.filter(n=>!exact.some(r=>r.name===n));
  const failed=relevant.filter(r=>r.status==='completed'&&!OK.has(r.conclusion));
  const pending=relevant.filter(r=>r.status!=='completed');
  const untested=!failed.length&&!pending.length&&relevant.length>0&&!relevant.some(r=>r.conclusion==='success');
  const state=failed.length?'FAILURE':
    pending.length||missing.length||!relevant.length||untested?'PENDING':'SUCCESS';
  return {state,sha,missing,...(untested?{untested:true,note:UNTESTED_NOTE}:{}),
    runs:relevant.map(r=>({id:r.id,name:r.name,status:r.status,conclusion:r.conclusion??null,url:r.html_url??null,
      ...(r.details_url?{detailsUrl:r.details_url}:{})}))};
}

// A check run id is not the Actions job id. The job comes from the check
// run's details_url/html_url (.../actions/runs/R/job/J) or, when only the run
// is linked, from that run's job list by exact name.
const JOB_URL=/\/actions\/runs\/(\d+)\/jobs?\/(\d+)(?:[/?#]|$)/;
const RUN_URL=/\/actions\/runs\/(\d+)(?:[/?#]|$)/;
export async function actionsJobId(github,repo,run){
  const urls=[run.detailsUrl,run.url].map(u=>String(u??''));
  for(const u of urls){const m=JOB_URL.exec(u);if(m)return Number(m[2]);}
  for(const u of urls){
    const m=RUN_URL.exec(u);
    if(!m)continue;
    const jobs=(await github.runJobs(repo,Number(m[1]))).filter(j=>j?.name===run.name);
    if(jobs.length===1&&Number.isSafeInteger(Number(jobs[0].id)))return Number(jobs[0].id);
  }
  return null;
}

// sleep y now (opcionales, al final) permiten probar la espera sin dormir.
export function createChecks({github,config,remoteWrite,remoteRead,missionContext,recordActivity,sleep=realSleep,now=Date.now}){
  async function verdict(repo,sha){
    return evaluateRuns(await github.checkRuns(repo,sha),sha,checksForRepo(config,repo).requiredChecks);
  }
  // El dispatch del workflow configurado falló. Con 404 (no existe en el repo)
  // o 422 (no acepta workflow_dispatch) el check se registra igual y vale el
  // CI propio del repo; un repo sin ningún workflow es NO_CI (si esa consulta
  // falla no se inventa). Cualquier otro fallo corta con su causa.
  async function repoCiFallback(repo,workflow,error){
    const cause=shortCause(error);
    if(![404,422].includes(error?.status))
      throw new Error('CHECKS_DISPATCH_FAILED: '+cause+'; no se pudo disparar '+workflow+': reintenta zana_checks_start y, si sigue, avisa al usuario');
    let total=null;
    try{total=await github.workflowCount(repo);}catch{total=null;}
    if(total===0)
      throw new Error('NO_CI: '+repo+' no tiene workflows de GitHub Actions; instala .github/workflows/'+workflow+' (zana_bootstrap_setup lo revisa) o pide al usuario que configure CI');
    return cause;
  }
  return {
    verdict,
    async start(missionId,session){
      const ctx=await missionContext(missionId,session.sessionId,{write:true});
      const sha=await github.branchHead(ctx.repo,ctx.branch);
      const workflow=checksForRepo(config,ctx.repo).workflow;
      const all=(await github.workflowRuns(ctx.repo,sha)).filter(r=>r.head_sha===sha);
      let runs=all.filter(r=>String(r.path??'').endsWith('/'+workflow)||String(r.path??'')===workflow);
      let dispatched=false,fallbackCause=null;
      if(!runs.length){
        try{await github.dispatchWorkflow(ctx.repo,workflow,ctx.branch);dispatched=true;}
        catch(error){fallbackCause=await repoCiFallback(ctx.repo,workflow,error);runs=all;}
      }
      const checkId=randomUUID();
      // La fila guarda el workflow configurado también en el fallback: status
      // lo compara con la política vigente (CHECKS_POLICY_CHANGED).
      await remoteWrite(db=>{
        recordActivity(db,{sessionId:session.sessionId,clientId:session.clientId,missionId,kind:'CHECKS_START',tool:'zana_checks_start'});
        db.prepare('INSERT INTO remote_checks(check_id,mission_id,sha,workflow,dispatched,session_id,created_at) VALUES(?,?,?,?,?,?,?)')
          .run(checkId,missionId,sha,workflow,dispatched?1:0,session.sessionId,new Date().toISOString());
      });
      return {checkId,missionId,sha,branch:ctx.branch,workflow,dispatched,
        associatedRuns:runs.map(r=>({id:r.id,status:r.status,conclusion:r.conclusion??null,url:r.html_url??null})),
        note:fallbackCause?'No se pudo disparar '+workflow+' ('+fallbackCause+'). Se usarán los check runs que este SHA tenga de cualquier workflow: el CI propio del repo, disparado por el push o el PR'+
            (runs.length?'.':'; todavía no hay corridas sobre este SHA (si el CI corre en pull_request, abre el PR).')+' Consulta zana_checks_status con waitSeconds: 30.':
          dispatched?'Dispatched '+workflow+' on '+ctx.branch+'; it runs on the branch head at dispatch time. Status is always read for this exact SHA.':
          'Associated the runs this SHA already has.',
        ...(fallbackCause?{fallback:'REPO_CI'}:{})};
    },
    // waitSeconds (0-40, por defecto 0): con el estado PENDING el servidor
    // espera y re-consulta solo, sin pasar el deadline de la tool.
    async status(checkId,{waitSeconds=0}={}){
      if(!Number.isInteger(waitSeconds)||waitSeconds<0||waitSeconds>MAX_WAIT_SECONDS)
        throw new Error('INVALID_WAIT: waitSeconds debe ser un entero entre 0 y '+MAX_WAIT_SECONDS+' (0 no espera; se recomienda 30)');
      const startedAt=now();
      const row=await remoteRead(db=>db?.prepare('SELECT * FROM remote_checks WHERE check_id=?').get(checkId)??null);
      if(!row)throw new Error('UNKNOWN_CHECK: checkId desconocido; llama zana_checks_start o zana_review_request (que inicia los checks solo)');
      const ctx=await missionContext(row.mission_id,null,{allowInactive:true});
      if(row.workflow!==checksForRepo(config,ctx.repo).workflow)
        throw new Error('CHECKS_POLICY_CHANGED: workflow changed since checks_start; start a new check');
      const toolMs=config.toolDeadlineMs??TOOL_DEADLINE_MS;
      const deadline=createDeadline(toolMs-(waitSeconds?WAIT_SAFETY_MS:0),now);
      // `cut` es lo que devuelve step cuando el deadline interno no deja leer (y anota 'check-runs' en partial).
      const cut={state:'UNKNOWN',sha:row.sha,missing:[],runs:[]};
      const read=()=>deadline.step(()=>verdict(ctx.repo,row.sha),'check-runs',{fallback:cut});
      let result=await read();
      const waitFrom=now(),waitEnd=startedAt+Math.min(waitSeconds*1000,toolMs-WAIT_MARGIN_MS);
      let waitedMs=0,waitError=null;
      while(result.state==='PENDING'&&!waitError&&now()<waitEnd){
        await sleep(Math.min(POLL_MS,waitEnd-now()));
        // Un fallo al re-consultar no bota la espera: queda el último PENDING leído. Lo mismo si el
        // deadline interno se agota durante la espera: la respuesta es ese último PENDING, con
        // 'check-runs' en `partial`, y no el UNKNOWN del corte.
        let next=result;
        try{next=await read();}catch(error){waitError=shortCause(error);}
        waitedMs=now()-waitFrom;
        if(next===cut)break;
        result=next;
      }
      let head=null,headError=null;
      try{head=await deadline.step(()=>github.branchHead(ctx.repo,ctx.branch),'branch-head',{fallback:null});}
      catch(error){headError=String(error?.message??error).slice(0,200);}
      if(head===null&&!headError&&deadline.partial.includes('branch-head'))headError='branch head read exceeded the tool deadline';
      const failures=[];
      if(result.state==='FAILURE'){
        // Job logs get their own budget, shared by all failed jobs.
        const logs=createDeadline(Math.min(LOG_BUDGET_MS,deadline.remaining()));
        for(const run of result.runs.filter(r=>r.status==='completed'&&!OK.has(r.conclusion)).slice(0,MAX_FAILED_LOGS)){
          let logTail;
          try{logTail=await logs.step(async()=>{
            const jobId=await actionsJobId(github,ctx.repo,run);
            return jobId===null?['(log unavailable: no GitHub Actions job found for this check run)']:github.jobLogTail(ctx.repo,jobId,60);
          },'log:'+run.name,{fallback:['(log omitted: log time budget exhausted)']});}
          catch(error){logTail=['(log unavailable: '+String(error?.message??error).slice(0,200)+')'];}
          failures.push({name:run.name,url:run.url,logTail});
        }
        deadline.partial.push(...logs.partial);
      }
      return {checkId,missionId:row.mission_id,...result,failures,branchHead:head,
        headMoved:head===null?null:head!==row.sha,...(head===null?{headMovedReason:headError??'unknown'}:{}),
        partial:deadline.partial.length?deadline.partial:undefined,
        waitedMs,...(waitError?{waitError}:{}),
        ...(result.state==='PENDING'?{next:'Vuelve a llamar zana_checks_status con waitSeconds: 30: el servidor espera y re-consulta solo.'}:{})};
    },
  };
}
