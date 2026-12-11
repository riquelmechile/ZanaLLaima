// Contrato puro y sin efectos para Project Discovery. No acredita permisos,
// identidad de subagentes, consultas documentales ni consentimiento del usuario.
//
// Validación tolerante del plan (alternativas, fuentes e hitos): un campo
// desconocido se descarta y se lista en `ignoredFields`; un texto recuperable
// (largo excedido, lista de textos, fecha con hora, `checkedAt`, `dependsOn`
// ausente) se normaliza y se lista en `normalized`. Lo que ya era válido sale
// idéntico, con el mismo digest: la normalización solo actúa donde antes había
// un rechazo. El brief y sus respuestas siguen siendo estrictos.
import {createHash} from 'node:crypto';

const MAX_TEXT=3000;
const MAX_REPORT=50;
const FIELDS=Object.freeze([
  {key:'goal',question:'¿Qué problema debe resolver el proyecto y qué resultado esperas?',required:true},
  {key:'users',question:'¿Quién lo utilizará y qué necesita hacer?',required:true},
  {key:'platform',question:'¿Será web, móvil, escritorio, API u otro tipo de producto?',required:true},
  {key:'features',question:'¿Cuáles son las funcionalidades indispensables de la primera versión?',required:true},
  {key:'data',question:'¿Manejará datos personales, secretos o información sensible?',required:true},
  {key:'scale',question:'¿Qué escala, concurrencia o límites operativos debemos considerar?',required:false},
  {key:'integrations',question:'¿Con qué servicios o sistemas debe integrarse?',required:false},
  {key:'constraints',question:'¿Qué límites de costo, plazo, seguridad o tecnología debemos respetar?',required:false},
  {key:'deployment',question:'¿Tienes alguna preferencia de alojamiento o infraestructura?',required:false},
]);
const FIELD_MAP=new Map(FIELDS.map(x=>[x.key,x]));
const ANSWER_KEYS=[...FIELD_MAP.keys()];
const BRIEF_KEYS=['schema','idea','answers','revision','status'];
const SOURCE_KEYS=['title','url','checkedOn'];
const IDENTIFIER=/^[a-z][a-z0-9-]{0,47}$/;
const ID_RULE='a-z, 0-9 y guion, empieza con letra, máx. 48';
const AS_RETURNED='; usa el brief tal como lo devolvió el servidor';
// Claves del informe de tolerancia: avisos que acompañan a un plan, nunca parte de él.
export const REPORT_KEYS=Object.freeze(['ignoredFields','normalized']);
// Todas las claves de aviso que puede traer la respuesta de un borrador: las del informe y
// `truncated` (rutas de los textos que se RECORTARON por largo: ahí se perdió contenido; también
// figuran en `normalized`). Quien recibe un plan las quita antes de validarlo.
export const NOTICE_KEYS=Object.freeze([...REPORT_KEYS,'truncated']);

function fail(code,message){
  const e=new Error(`${code}: ${message}`);e.code=code;throw e;
}
// Qué llegó, sin repetir el valor: un error nunca devuelve contenido del llamador.
const got=value=>value===undefined?'nada':value===null?'null':Array.isArray(value)?'una lista':
  typeof value==='string'?'texto de '+value.trim().length+' caracteres':typeof value;
const newReport=()=>({ignoredFields:[],normalized:[],truncated:[]});
const note=(list,path)=>{if(list.length<MAX_REPORT&&!list.includes(path))list.push(path);};
function plain(value,path,keys){
  if(value===null||typeof value!=='object'||Array.isArray(value)||
    ![Object.prototype,null].includes(Object.getPrototypeOf(value)))
    fail('INVALID_OBJECT',path+': debe ser un objeto {'+keys.join(',')+'} (llegó '+got(value)+')');
  return value;
}
// Estricto (brief y respuestas): una clave desconocida es un error.
function exactKeys(value,allowed,path,hint=''){
  for(const key of Object.keys(plain(value,path,allowed)))
    if(!allowed.includes(key))fail('UNKNOWN_FIELD',path+'.'+key.slice(0,64)+': campo desconocido; claves válidas: '+allowed.join(', ')+hint);
}
// Tolerante (alternativas, fuentes, hitos): la clave desconocida se anota y
// nunca se copia al resultado, que se arma campo a campo.
function knownKeys(value,allowed,path,report,silent=[]){
  for(const key of Object.keys(plain(value,path,allowed)))
    if(!allowed.includes(key)&&!silent.includes(key))note(report.ignoredFields,path+'.'+key.slice(0,64));
  return value;
}
// Texto estricto: para lo que no admite recorte (idea, respuestas, URL).
function strict(value,path,{min=1,max=MAX_TEXT}={}){
  if(typeof value!=='string'||value.trim().length<min||value.trim().length>max)
    fail('INVALID_TEXT',path+': texto de '+min+'-'+max+' caracteres (llegó '+got(value)+')');
  return value.trim().normalize('NFC');
}
// Texto tolerante. Dentro del rango responde lo mismo que `strict`. Una lista
// de textos se une con «; ». Fuera del rango se recupera: saltos y tabulaciones
// pasan a un espacio, se quitan los caracteres de control, se colapsan los
// espacios y, si aún sobra, se recorta con «…». El resultado ya es estable:
// volver a validarlo no lo cambia.
function text(value,path,report,max){
  const list=Array.isArray(value)&&value.length>0&&value.every(x=>typeof x==='string'&&x.trim());
  if(typeof value!=='string'&&!list)
    fail('INVALID_TEXT',path+': debe ser texto de 1-'+max+' caracteres, o una lista de textos (llegó '+got(value)+')');
  if(!list){
    const trimmed=value.trim();
    if(trimmed.length>=1&&trimmed.length<=max)return trimmed.normalize('NFC');
  }
  let clean=(list?value.map(x=>x.trim()).join('; '):value).replace(/\s+/g,' ')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g,'').replace(/ {2,}/g,' ').trim().normalize('NFC');
  // Recorte sin dejar medio par sustituto al final. Se anota aparte: un recorte pierde contenido.
  if(clean.length>max){
    clean=clean.slice(0,max-1).replace(/[\uD800-\uDBFF]$/,'').trimEnd()+'…';
    note(report.truncated,path);
  }
  if(!clean)fail('INVALID_TEXT',path+': texto de 1-'+max+' caracteres; llegó vacío o quedó vacío al quitar espacios y caracteres de control');
  note(report.normalized,path);
  return clean;
}
function ident(value,path){
  const id=typeof value==='string'?value.trim().normalize('NFC'):'';
  if(!IDENTIFIER.test(id))fail('INVALID_ID',path+': '+ID_RULE+' (llegó '+got(value)+')');
  return id;
}
function day(value,path,report){
  if(typeof value!=='string'||!value.trim())
    fail('INVALID_TEXT',path+': fecha YYYY-MM-DD obligatoria (llegó '+got(value)+')');
  let date=value.trim().normalize('NFC');
  // Una marca ISO con hora (2026-11-10T12:00:00Z) se recorta a su fecha.
  if(/^\d{4}-\d\d-\d\d[T ]\S/.test(date)){date=date.slice(0,10);note(report.normalized,path);}
  if(!/^\d{4}-\d\d-\d\d$/.test(date)||
    Number.isNaN(Date.parse(date+'T00:00:00Z'))||
    new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date)
    fail('INVALID_DATE',path+': debe ser una fecha real YYYY-MM-DD, por ejemplo 2026-11-10');
  return date;
}
function frozen(value){
  if(value&&typeof value==='object'){
    for(const child of Object.values(value))frozen(child);
    Object.freeze(value);
  }
  return value;
}
// Un rechazo también cuenta lo que se ignoró: suele ser la pista de un nombre
// de campo mal escrito.
function tolerant(report,run){
  try{return run();}catch(e){
    if(report.ignoredFields.length&&e?.code){
      e.message+='. Campos desconocidos ignorados: '+report.ignoredFields.slice(0,8).join(', ');
      e.ignoredFields=[...report.ignoredFields];
    }
    throw e;
  }
}

export const discoveryQuestions=()=>FIELDS.map(x=>({...x}));

export function startDiscovery(idea){
  return frozen({schema:'zana.discovery.v1',idea:strict(idea,'idea',{min:12,max:2000}),
    answers:{},revision:0,status:'COLLECTING'});
}

export function answerDiscovery(brief,answers){
  checkBrief(brief);
  // Un brief listo puede revisarse antes de que exista una aprobación autenticada.
  exactKeys(answers,ANSWER_KEYS,'answers');
  if(Object.keys(answers).length===0)fail('EMPTY_ANSWERS','answers: envía al menos una respuesta con alguna de estas claves: '+ANSWER_KEYS.join(', '));
  const normalized={...brief.answers};
  for(const [key,value] of Object.entries(answers))normalized[key]=strict(value,'answers.'+key,{max:2000});
  const complete=FIELDS.filter(x=>x.required).every(x=>normalized[x.key]);
  return frozen({schema:brief.schema,idea:brief.idea,answers:normalized,
    revision:brief.revision+1,status:complete?'READY_FOR_PLAN':'COLLECTING'});
}

export function nextDiscoveryQuestions(brief,{limit=3,includeOptional=false}={}){
  checkBrief(brief);
  if(!Number.isInteger(limit)||limit<1||limit>5)fail('INVALID_LIMIT','limit: entero de 1 a 5');
  return FIELDS.filter(x=>(x.required||includeOptional)&&!brief.answers[x.key])
    .slice(0,limit).map(x=>({...x}));
}

export function checkBrief(brief){
  exactKeys(brief,BRIEF_KEYS,'brief',AS_RETURNED);
  if(brief.schema!=='zana.discovery.v1')fail('INVALID_SCHEMA','brief.schema: debe ser "zana.discovery.v1"'+AS_RETURNED);
  strict(brief.idea,'brief.idea',{min:12,max:2000});
  exactKeys(brief.answers,ANSWER_KEYS,'brief.answers',AS_RETURNED);
  for(const [key,value] of Object.entries(brief.answers))strict(value,'brief.answers.'+key,{max:2000});
  if(!Number.isSafeInteger(brief.revision)||brief.revision<0)
    fail('INVALID_REVISION','brief.revision: entero mayor o igual a 0'+AS_RETURNED);
  const complete=FIELDS.filter(x=>x.required).every(x=>brief.answers[x.key]);
  if(brief.status!==(complete?'READY_FOR_PLAN':'COLLECTING'))
    fail('INVALID_STATE','brief.status: no corresponde a las respuestas obligatorias'+AS_RETURNED);
  return true;
}

function source(value,path,report){
  plain(value,path,SOURCE_KEYS);
  // `checkedAt` se acepta como alias cuando falta `checkedOn`.
  const alias=value.checkedOn===undefined&&value.checkedAt!==undefined;
  knownKeys(value,SOURCE_KEYS,path,report,alias?['checkedAt']:[]);
  const url=strict(value.url,path+'.url',{max:1000});
  let parsed;
  try{parsed=new URL(url)}catch{fail('INVALID_SOURCE',path+'.url: debe ser una URL https válida')}
  if(parsed.protocol!=='https:'||parsed.username||parsed.password||!parsed.hostname||parsed.hash)
    fail('INVALID_SOURCE',path+'.url: solo una URL https pública, sin credenciales ni fragmento (#)');
  if(alias)note(report.normalized,path+'.checkedOn');
  const checkedOn=day(alias?value.checkedAt:value.checkedOn,path+'.checkedOn',report);
  return {title:text(value.title,path+'.title',report,160),url:parsed.href,checkedOn};
}
function option(value,path,report){
  knownKeys(value,['id','technology','rationale','benefits','tradeoffs','sources'],path,report);
  const id=ident(value.id,path+'.id');
  if(!Array.isArray(value.sources)||value.sources.length===0||value.sources.length>12)
    fail('MISSING_EVIDENCE',path+'.sources: lista de 1-12 fuentes {title,url,checkedOn}; cada alternativa necesita al menos una (llegó '+
      (Array.isArray(value.sources)?value.sources.length+' fuentes':got(value.sources))+')');
  return {id,technology:text(value.technology,path+'.technology',report,180),
    rationale:text(value.rationale,path+'.rationale',report,1000),
    benefits:text(value.benefits,path+'.benefits',report,1000),
    tradeoffs:text(value.tradeoffs,path+'.tradeoffs',report,1000),
    sources:value.sources.map((x,i)=>source(x,path+'.sources['+i+']',report))};
}
// Ids únicos dentro de una lista ya validada; devuelve el conjunto.
function uniqueIds(items,label){
  const ids=new Set();
  items.forEach((x,i)=>{
    if(ids.has(x.id))fail('DUPLICATE_ID',label+'['+i+'].id: "'+x.id+'" está repetido; cada id debe ser único');
    ids.add(x.id);
  });
  return ids;
}
function milestones(raw,report){
  if(!Array.isArray(raw)||raw.length===0||raw.length>40)
    fail('INVALID_MILESTONES','milestones: lista de 1-40 hitos {id,objective,acceptance,dependsOn}');
  const result=raw.map((m,i)=>{
    const path='milestones['+i+']';
    knownKeys(m,['id','objective','acceptance','dependsOn'],path,report);
    const id=ident(m.id,path+'.id');
    // Sin `dependsOn` el hito no depende de ninguno.
    if(m.dependsOn==null)note(report.normalized,path+'.dependsOn');
    const deps=m.dependsOn??[];
    if(!Array.isArray(deps)||deps.length>20)
      fail('INVALID_DEPENDENCIES',path+'.dependsOn: lista de hasta 20 ids de otros hitos de este plan; usa [] si no depende de ninguno (llegó '+got(deps)+')');
    deps.forEach((d,j)=>{
      if(typeof d!=='string'||!IDENTIFIER.test(d))
        fail('INVALID_DEPENDENCIES',path+'.dependsOn['+j+']: debe ser el id de otro hito ('+ID_RULE+')');
    });
    return {id,objective:text(m.objective,path+'.objective',report,1000),
      acceptance:text(m.acceptance,path+'.acceptance',report,1000),dependsOn:[...deps]};
  });
  const ids=uniqueIds(result,'milestones');
  result.forEach((m,i)=>m.dependsOn.forEach((d,j)=>{
    if(!ids.has(d)||d===m.id||m.dependsOn.indexOf(d)!==j)
      fail('INVALID_DEPENDENCIES','milestones['+i+'].dependsOn['+j+']: "'+d+'" debe ser el id de OTRO hito de este plan, sin repetirse');
  }));
  const map=new Map(result.map(m=>[m.id,m]));
  const visited=new Set(),visiting=new Set();
  function visit(id){
    if(visiting.has(id))fail('CYCLIC_DEPENDENCY','milestones: las dependencias forman un ciclo que pasa por "'+id+'"; quita una de esas dependencias');
    if(visited.has(id))return;
    visiting.add(id);for(const dep of map.get(id).dependsOn)visit(dep);
    visiting.delete(id);visited.add(id);
  }
  for(const m of result)visit(m.id);
  return result;
}
function build({brief,alternatives,selectedId,milestones:steps},report){
  checkBrief(brief);
  if(brief.status!=='READY_FOR_PLAN')
    fail('DISCOVERY_INCOMPLETE','brief.answers: faltan respuestas obligatorias ('+
      FIELDS.filter(x=>x.required&&!brief.answers[x.key]).map(x=>x.key).join(', ')+'); complétalas antes de pedir el plan');
  if(!Array.isArray(alternatives)||alternatives.length<2||alternatives.length>12)
    fail('INVALID_ALTERNATIVES','alternatives: lista de 2-12 alternativas técnicas comparadas {id,technology,rationale,benefits,tradeoffs,sources}');
  const options=alternatives.map((x,i)=>option(x,'alternatives['+i+']',report));
  const ids=uniqueIds(options,'alternatives');
  if(!ids.has(selectedId))fail('INVALID_SELECTION','selectedId: debe ser el id de una de las alternativas ('+[...ids].join(', ')+')');
  const payload={schema:'zana.project-plan.v1',brief:{idea:brief.idea,answers:Object.fromEntries(FIELDS.filter(f=>brief.answers[f.key]).map(f=>[f.key,brief.answers[f.key]])),revision:brief.revision},
    alternatives:options,selectedId,milestones:milestones(steps,report)};
  // El digest cubre solo el contenido canónico: ni campos ignorados ni avisos.
  const digest=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  // A draft is NOT permission to create a repository, merge or deploy.
  return {...payload,digest,approval:'PENDING_AUTHENTICATED_USER'};
}

// Por omisión devuelve solo el plan (la forma canónica que se guarda y se
// aprueba). Con `notices:true` la respuesta lleva además, FUERA del contenido
// del plan y solo si hay algo que decir, `ignoredFields`, `normalized` y
// `truncated` (los textos recortados por largo).
export function draftProjectPlan(args,{notices=false}={}){
  const report=newReport();
  return tolerant(report,()=>{
    const plan=build(args,report);
    return frozen(notices?{...plan,
      ...(report.ignoredFields.length?{ignoredFields:report.ignoredFields}:{}),
      ...(report.normalized.length?{normalized:report.normalized}:{}),
      ...(report.truncated.length?{truncated:report.truncated}:{})}:plan);
  });
}
// Avisos de tolerancia de un plan con forma de plan guardable ({brief,
// alternatives,selectedId,milestones}); para quien lo valida por otra vía.
// `truncated` viene solo si hubo algún recorte.
export function planNotices(plan){
  const report=newReport();
  build({brief:{...plan.brief,schema:'zana.discovery.v1',status:'READY_FOR_PLAN'},alternatives:plan.alternatives,
    selectedId:plan.selectedId,milestones:plan.milestones},report);
  const {truncated,...rest}=report;
  return truncated.length?{...rest,truncated}:rest;
}
