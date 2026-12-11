// Remote-mode configuration from the server environment. Fails closed on
// anything unclear. Secrets are referenced by variable name only; their values
// stay in the environment file outside the repository.
import {validRepoPattern,repoMatches,validRefName,LOGIN} from './github-api.mjs';
import {allowedUrl} from './downstream.mjs';
import {parseRepoChecks} from './checks-policy.mjs';

const list=v=>String(v??'').split(',').map(x=>x.trim()).filter(Boolean);
const int=(v,def,min,max,name)=>{
  if(v===undefined||v==='')return def;
  const n=Number(v);
  if(!Number.isInteger(n)||n<min||n>max)throw new Error(name+' must be an integer '+min+'-'+max);
  return n;
};

export function remoteConfig(env=process.env){
  const repos=list(env.ZANA_GITHUB_REPOS);
  for(const r of repos)if(!validRepoPattern(r))throw new Error('ZANA_GITHUB_REPOS has an invalid repository: '+r+' (use owner/repo or owner/*)');
  // No default: the reviewer account is the operator's own and is set only in
  // the server env. Missing → null: the server refuses to start, /health is
  // degraded and delivery is never ready; read-only operator CLI still works.
  const reviewerLogin=String(env.ZANA_REVIEWER_LOGIN??'').trim()||null;
  if(reviewerLogin&&!LOGIN.test(reviewerLogin))throw new Error('ZANA_REVIEWER_LOGIN is not a GitHub login');
  const checksWorkflow=env.ZANA_CHECKS_WORKFLOW||'zana-checks.yml';
  if(!/^[A-Za-z0-9._-]{1,100}\.ya?ml$/.test(checksWorkflow))throw new Error('ZANA_CHECKS_WORKFLOW must be a workflow file name');
  const merge=env.ZANA_MERGE_ENABLED??'true';
  if(!['true','false'].includes(merge))throw new Error('ZANA_MERGE_ENABLED must be true or false');
  const mergeMethod=env.ZANA_MERGE_METHOD||'squash';
  if(!['squash','merge','rebase'].includes(mergeMethod))throw new Error('ZANA_MERGE_METHOD must be squash, merge or rebase');
  const downstreamUrl=env.ZANA_DOWNSTREAM_GITHUB_URL||'https://api.githubcopilot.com/mcp/';
  if(!allowedUrl(downstreamUrl))throw new Error('ZANA_DOWNSTREAM_GITHUB_URL must be https (or http to a private address)');
  const toolsets=env.ZANA_DOWNSTREAM_GITHUB_TOOLSETS||'context,repos,pull_requests,git,actions';
  if(!/^[a-z_]+(,[a-z_]+)*$/.test(toolsets))throw new Error('ZANA_DOWNSTREAM_GITHUB_TOOLSETS must be a comma list');
  const requiredChecks=list(env.ZANA_REQUIRED_CHECKS);
  if(requiredChecks.some(x=>x.length>120))throw new Error('ZANA_REQUIRED_CHECKS names too long');
  const repoChecks=parseRepoChecks(env.ZANA_REPO_CHECKS_JSON,repos);
  const apiUrl=env.ZANA_GITHUB_API_URL||'https://api.github.com';
  if(!allowedUrl(apiUrl))throw new Error('ZANA_GITHUB_API_URL must be https (or http to a private address)');
  const distinct=env.ZANA_DISTINCT_REVIEWER_CLIENT??'false';
  if(!['true','false'].includes(distinct))throw new Error('ZANA_DISTINCT_REVIEWER_CLIENT must be true or false');
  const full=env.ZANA_GITHUB_FULL_ACCESS??'false';
  if(!['true','false'].includes(full))throw new Error('ZANA_GITHUB_FULL_ACCESS must be true or false');
  if(full==='true'&&!String(env.ZANA_BOOTSTRAP_GITHUB_TOKEN??'').trim())throw new Error('GITHUB_FULL_ACCESS_TOKEN_MISSING: ZANA_BOOTSTRAP_GITHUB_TOKEN is required');
  if(full==='true'&&String(env.ZANA_BOOTSTRAP_GITHUB_TOKEN).trim()===String(env.ZANA_DOWNSTREAM_GITHUB_TOKEN??'').trim())
    throw new Error('GITHUB_FULL_ACCESS_TOKEN_SHARED: bootstrap token must differ from missions token');
  // Origen público del servidor, para armar enlaces a la página del operador.
  // src/http.mjs valida el valor completo al arrancar; aquí un valor ilegible es null.
  const publicHost=String(env.ZANA_PUBLIC_HOST??'').trim();
  let publicOrigin=null;
  try{
    const url=new URL(env.ZANA_PUBLIC_MCP_URL||(publicHost?'https://'+publicHost:''));
    if(url.protocol==='https:')publicOrigin=url.origin;
  }catch{}
  return Object.freeze({repos,reviewerLogin,publicOrigin,distinctReviewerClient:distinct==='true',githubFullAccess:full==='true',
    claimTtlMinutes:int(env.ZANA_TICKET_CLAIM_TTL_MINUTES,240,10,10080,'ZANA_TICKET_CLAIM_TTL_MINUTES'),
    // Claim sin actividad de la revisora: vuelve a OPEN (0 = desactivado). Recordatorio de un ticket OPEN sin reclamar.
    reviewClaimIdleMinutes:int(env.ZANA_REVIEW_CLAIM_IDLE_MINUTES,30,0,240,'ZANA_REVIEW_CLAIM_IDLE_MINUTES'),
    reviewRemindMinutes:int(env.ZANA_REVIEW_REMIND_MINUTES,15,1,240,'ZANA_REVIEW_REMIND_MINUTES'),
    // Horas sin actividad tras las que zana_mission_init estaciona sola la misión que ocupa el slot (0 = desactivado).
    missionIdleParkHours:int(env.ZANA_MISSION_IDLE_PARK_HOURS,6,0,720,'ZANA_MISSION_IDLE_PARK_HOURS'),
    toolDeadlineMs:int(env.ZANA_TOOL_DEADLINE_MS,45000,5000,300000,'ZANA_TOOL_DEADLINE_MS'),checksWorkflow,requiredChecks,repoChecks,mergeEnabled:merge==='true',mergeMethod,
    ticketTtlMinutes:int(env.ZANA_TICKET_TTL_MINUTES,120,5,1440,'ZANA_TICKET_TTL_MINUTES'),
    reviewMaxDiffBytes:int(env.ZANA_REVIEW_MAX_DIFF_BYTES,1_800_000,100_000,1_900_000,'ZANA_REVIEW_MAX_DIFF_BYTES'),
    prLineBudget:int(env.ZANA_PR_LINE_BUDGET,1200,50,5000,'ZANA_PR_LINE_BUDGET'),
    apiUrl,downstreamUrl,toolsets,
    downstreamTimeoutMs:int(env.ZANA_DOWNSTREAM_TIMEOUT_MS,30000,1000,300000,'ZANA_DOWNSTREAM_TIMEOUT_MS'),
    authorToken:env.ZANA_DOWNSTREAM_GITHUB_TOKEN||null,reviewerToken:env.ZANA_REVIEWER_TOKEN||null,
    // Opcional y aparte del de misiones: solo crea repositorios (bootstrap).
    bootstrapToken:env.ZANA_BOOTSTRAP_GITHUB_TOKEN||null});
}
// Exacto u `owner/*`; lo que no es un owner/repo válido nunca está permitido.
export const repoAllowed=(config,repo)=>repoMatches(config.repos,repo);
export {validRefName};
