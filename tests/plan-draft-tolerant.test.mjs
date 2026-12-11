// Plan tolerante: zana_project_plan_draft ya no falla por trámites. Campos
// desconocidos ignorados y listados, textos recuperables normalizados, errores
// con ruta y regla; y el digest de un plan que ya era válido no cambia.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {startDiscovery,answerDiscovery,checkBrief,nextDiscoveryQuestions,discoveryQuestions,draftProjectPlan,planNotices,REPORT_KEYS} from '../src/project-discovery.mjs';
import {canonicalPlan} from '../src/project-bootstrap.mjs';
import {createProjectWorkspace,updateProjectWorkspace,getProjectWorkspace} from '../src/project-workspace.mjs';
import {requestPlanApproval} from '../src/plan-approval.mjs';
import {Client,InMemoryTransport} from '@modelcontextprotocol/client';
import {remoteFixture} from './helpers/remote-fixture.mjs';

const IDEA='Crear una plataforma segura de pedidos para pequeñas tiendas.';
const brief=()=>answerDiscovery(startDiscovery(IDEA),{
  goal:'Gestionar pedidos y comprobantes',users:'Vendedores y administradores',
  platform:'Web responsive',features:'Pedidos, catálogo y exportación',data:'Sí, información de clientes'});
const options=()=>[
  {id:'a',technology:'TypeScript + PostgreSQL',rationale:'Integración web y datos relacionales',
    benefits:'Ecosistema y tipos',tradeoffs:'Requiere runtime Node',
    sources:[{title:'TypeScript Handbook',url:'https://www.typescriptlang.org/docs/',checkedOn:'2026-11-10'}]},
  {id:'b',technology:'Go + PostgreSQL',rationale:'Servicios compilados y concurrencia',
    benefits:'Binario único',tradeoffs:'Menos reutilización con frontend',
    sources:[{title:'Go documentation',url:'https://go.dev/doc/',checkedOn:'2026-11-10'}]}];
const steps=()=>[
  {id:'core',objective:'Modelo y acceso seguro',acceptance:'Pruebas de autorización aprobadas',dependsOn:[]},
  {id:'ui',objective:'Interfaz',acceptance:'Flujos E2E aprobados',dependsOn:['core']}];
const input=(change=()=>{})=>{
  const x={brief:brief(),alternatives:options(),selectedId:'a',milestones:steps()};change(x);return x;
};
const draft=change=>draftProjectPlan(input(change),{notices:true});
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const PLAN_KEYS=['schema','brief','alternatives','selectedId','milestones','digest','approval'];
const code=(fn,expected,pattern)=>assert.throws(fn,e=>{
  assert.equal(e.code,expected,e.message);
  assert.match(e.message,pattern);
  return true;
});

// Valores fijos calculados con el código anterior a la tolerancia
// (git show 3129955:src/project-discovery.mjs): digest y sha256 del plan completo.
const GOLDEN={
  simple:['87be81dd6c6d3f1fd9fe0ab4fd2b6818dabe4b3d362a8ebc61cb5045d91a943e','af56d2a78fecd2383dda894c23bfbb833b71dd64a890ce24b3ccd12e83254561'],
  odd:['1556719b7fa65018334a4ddca92ea69babaa260b166f74817f60b037180b4a57','1c5b4d20b418dcd0693565f60557013ec9ef03f8cae1ee8e9bc7bd6a936f3e6b'],
  oddBrief:'be22335ebd33c8aa9c67d781d5f46596f58177ce59ffdf6813f413fa31ba2ee6',
};
// Rarezas que ya eran válidas: espacios, saltos, controles, NFD, URL sin normalizar y textos al máximo.
function oddInput(){
  const alternatives=options();
  Object.assign(alternatives[0],{id:'  a  ',technology:'  TypeScript\n+  PostgreSQL\t',rationale:'Linea 1\r\n\r\nLinea   2 \u0007 fin',
    benefits:'Café con tipos',tradeoffs:'x'.repeat(1000),
    sources:[{title:'  Título  ',url:'  HTTPS://Example.ORG:443/a/../b?q=1  ',checkedOn:'2026-11-10'},
      {title:'t'.repeat(160),url:'https://example.org/%7Euser',checkedOn:' 2024-02-29 '}]});
  const milestones=steps();
  milestones[0].objective='  Modelo\n\ny   acceso  ';milestones[1].acceptance='\tFlujos E2E​ aprobados\n';
  milestones.push({id:'x9-z',objective:'o',acceptance:'a',dependsOn:['ui','core']});
  return {brief:answerDiscovery(brief(),{scale:'  Cien   usuarios\nconcurrentes ',deployment:'Railway'}),alternatives,selectedId:'a',milestones};
}

test('digest estable: un plan que ya era válido produce exactamente el mismo plan y digest',()=>{
  const simple=draftProjectPlan(input());
  assert.deepEqual([simple.digest,sha(simple)],GOLDEN.simple);
  const odd=draftProjectPlan(oddInput());
  assert.equal(sha(oddInput().brief),GOLDEN.oddBrief);
  assert.deepEqual([odd.digest,sha(odd)],GOLDEN.odd);
  // Sin nada que avisar, pedir avisos no agrega ninguna clave.
  for(const args of [input(),oddInput()]){
    const noticed=draftProjectPlan(args,{notices:true});
    assert.deepEqual(Object.keys(noticed),PLAN_KEYS);
    assert.equal(sha(noticed),sha(draftProjectPlan(args)));
    assert.equal(Object.isFrozen(noticed.milestones),true);
  }
  assert.equal(canonicalPlan(odd).digest,GOLDEN.odd[0]);
  assert.deepEqual(planNotices(odd),{ignoredFields:[],normalized:[]});
});

test('campos desconocidos: se descartan, se listan con su ruta y no entran al digest',()=>{
  const plan=draft(x=>{
    x.alternatives[0].notes='nota';x.alternatives[1].sources[0].publisher='Go';
    x.alternatives[0].sources[0].checkedAt='2020-01-01'; // con checkedOn presente, checkedAt sobra
    x.milestones[1].estimate=3;x.milestones[0]['__proto__x']=1;
  });
  assert.deepEqual(plan.ignoredFields,['alternatives[0].notes','alternatives[0].sources[0].checkedAt',
    'alternatives[1].sources[0].publisher','milestones[0].__proto__x','milestones[1].estimate']);
  assert.equal(plan.normalized,undefined);
  assert.equal(plan.digest,GOLDEN.simple[0]);
  assert.equal(JSON.stringify(plan).includes('nota'),false);
  assert.equal(Object.isFrozen(plan.ignoredFields),true);
  // Sin avisos pedidos, el plan sale limpio aunque haya habido campos de más.
  assert.deepEqual(Object.keys(draftProjectPlan(input(x=>{x.milestones[0].extra=1;}))),PLAN_KEYS);
  // Como máximo 50 rutas, sin repetir y con el nombre acotado.
  const many=draft(x=>{for(let i=0;i<70;i++)x.milestones[0]['k'+i]=i;x.milestones[1]['z'.repeat(200)]=1;});
  assert.equal(many.ignoredFields.length,50);
  assert.equal(many.digest,GOLDEN.simple[0]);
  assert.equal(draft(x=>{x.alternatives[0]['z'.repeat(200)]=1;}).ignoredFields[0],'alternatives[0].'+'z'.repeat(64));
});

test('normalización: largo excedido, listas de textos, fecha con hora, checkedAt y dependsOn ausente',()=>{
  const long='palabra   con\n\nsaltos\ty \u0007control '.repeat(80);
  const plan=draft(x=>{
    x.alternatives[0].rationale=long;                                  // largo excedido
    x.alternatives[0].benefits=['Ecosistema ',' tipos','CI\nrápido'];  // lista de textos
    x.alternatives[1].sources[0].title='t'.repeat(159)+'😀😀';         // recorte sin partir un par sustituto
    x.alternatives[1].sources[0].checkedOn='2026-11-10T12:30:00Z';     // fecha con hora
    delete x.alternatives[0].sources[0].checkedOn;x.alternatives[0].sources[0].checkedAt='2026-11-09 08:00'; // alias
    delete x.milestones[0].dependsOn;x.milestones[1].dependsOn=null;x.milestones[1].acceptance=['E2E','accesibilidad'];
    x.milestones[1].dependsOn=undefined;
    x.milestones[0].objective=' '.repeat(1500)+'Modelo'+' '.repeat(1500); // solo sobraban espacios
  });
  assert.deepEqual(plan.normalized,['alternatives[0].rationale','alternatives[0].benefits','alternatives[0].sources[0].checkedOn',
    'alternatives[1].sources[0].checkedOn','alternatives[1].sources[0].title','milestones[0].dependsOn','milestones[1].dependsOn',
    'milestones[1].acceptance']);
  assert.equal(plan.ignoredFields,undefined);
  const [a,b]=plan.alternatives;
  assert.equal(a.rationale.length,1000);
  assert.match(a.rationale,/^palabra con saltos y control palabra con saltos y control .*…$/);
  assert.equal(a.benefits,'Ecosistema; tipos; CI rápido');
  assert.equal(a.sources[0].checkedOn,'2026-11-09');
  assert.equal(b.sources[0].checkedOn,'2026-11-10');
  assert.equal(b.sources[0].title,'t'.repeat(159)+'…');
  assert.deepEqual(plan.milestones.map(m=>m.dependsOn),[[],[]]);
  assert.equal(plan.milestones[1].acceptance,'E2E; accesibilidad');
  assert.equal(plan.milestones[0].objective,'Modelo');
  // Estable: el plan normalizado ya es canónico; volver a validarlo no avisa ni cambia el digest.
  const again=canonicalPlan(JSON.parse(JSON.stringify(Object.fromEntries(PLAN_KEYS.map(k=>[k,plan[k]])))));
  assert.equal(again.digest,plan.digest);
  assert.deepEqual(planNotices(again),{ignoredFields:[],normalized:[]});
  // Un texto que cabe solo al colapsar espacios internos también se recupera, sin recorte.
  const wide=draft(x=>{x.milestones[0].objective=('a'+' '.repeat(30)).repeat(40);});
  assert.equal(wide.milestones[0].objective,Array(40).fill('a').join(' '));
  assert.deepEqual(wide.normalized,['milestones[0].objective']);
});

test('se sigue rechazando lo inválido de verdad, con ruta y regla',()=>{
  // Tipo incorrecto, vacío o vacío tras normalizar.
  code(()=>draft(x=>{x.alternatives[1].tradeoffs=42;}),'INVALID_TEXT',/^INVALID_TEXT: alternatives\[1\]\.tradeoffs: debe ser texto de 1-1000 caracteres, o una lista de textos \(llegó number\)$/);
  code(()=>draft(x=>{x.milestones[0].objective='   ';}),'INVALID_TEXT',/^INVALID_TEXT: milestones\[0\]\.objective: texto de 1-1000 caracteres; llegó vacío/);
  code(()=>draft(x=>{x.milestones[0].objective='\u0007'.repeat(1200);}),'INVALID_TEXT',/milestones\[0\]\.objective: .*quedó vacío/);
  code(()=>draft(x=>{delete x.alternatives[0].technology;}),'INVALID_TEXT',/alternatives\[0\]\.technology: debe ser texto de 1-180 caracteres.*\(llegó nada\)/);
  for(const bad of [[],['ok',''],['ok',7],null,{a:1}])
    code(()=>draft(x=>{x.alternatives[0].benefits=bad;}),'INVALID_TEXT',/alternatives\[0\]\.benefits: /);
  // La URL no se recorta ni se adivina.
  code(()=>draft(x=>{x.alternatives[0].sources[0].url='https://example.org/'+'a'.repeat(1000);}),'INVALID_TEXT',/alternatives\[0\]\.sources\[0\]\.url: texto de 1-1000 caracteres \(llegó texto de 1020 caracteres\)/);
  code(()=>draft(x=>{x.alternatives[0].sources[0].url='no es url';}),'INVALID_SOURCE',/alternatives\[0\]\.sources\[0\]\.url: debe ser una URL https válida/);
  code(()=>draft(x=>{x.alternatives[1].sources[0].url='https://example.org/#x';}),'INVALID_SOURCE',/alternatives\[1\]\.sources\[0\]\.url: solo una URL https pública/);
  // Fechas.
  code(()=>draft(x=>{x.alternatives[0].sources[0].checkedOn='2026-02-30';}),'INVALID_DATE',/alternatives\[0\]\.sources\[0\]\.checkedOn: debe ser una fecha real YYYY-MM-DD/);
  code(()=>draft(x=>{x.alternatives[0].sources[0].checkedOn='ayer';}),'INVALID_DATE',/checkedOn/);
  code(()=>draft(x=>{x.alternatives[0].sources[0].checkedOn='2026-02-30T10:00:00Z';}),'INVALID_DATE',/checkedOn/);
  code(()=>draft(x=>{x.alternatives[0].sources[0].checkedOn=20261110;}),'INVALID_TEXT',/checkedOn: fecha YYYY-MM-DD obligatoria \(llegó number\)/);
  // Un nombre de campo mal escrito queda a la vista en el propio error.
  code(()=>draft(x=>{delete x.alternatives[0].sources[0].checkedOn;x.alternatives[0].sources[0].verifiedOn='2026-11-10';}),'INVALID_TEXT',
    /alternatives\[0\]\.sources\[0\]\.checkedOn: fecha YYYY-MM-DD obligatoria \(llegó nada\)\. Campos desconocidos ignorados: alternatives\[0\]\.sources\[0\]\.verifiedOn$/);
  assert.throws(()=>draft(x=>{delete x.alternatives[0].sources[0].checkedOn;x.alternatives[0].sources[0].verifiedOn='x';}),
    e=>{assert.deepEqual(e.ignoredFields,['alternatives[0].sources[0].verifiedOn']);return true;});
  // MISSING_EVIDENCE, INVALID_ID, INVALID_DEPENDENCIES, INVALID_OBJECT.
  code(()=>draft(x=>{x.alternatives[1].sources=[];}),'MISSING_EVIDENCE',/^MISSING_EVIDENCE: alternatives\[1\]\.sources: lista de 1-12 fuentes \{title,url,checkedOn\}; cada alternativa necesita al menos una \(llegó 0 fuentes\)$/);
  code(()=>draft(x=>{delete x.alternatives[0].sources;}),'MISSING_EVIDENCE',/alternatives\[0\]\.sources: .*\(llegó nada\)/);
  code(()=>draft(x=>{x.alternatives[0].sources=Array(13).fill(x.alternatives[0].sources[0]);}),'MISSING_EVIDENCE',/\(llegó 13 fuentes\)/);
  code(()=>draft(x=>{x.milestones.push({id:'Fase 3',objective:'o',acceptance:'a',dependsOn:[]});}),'INVALID_ID',
    /^INVALID_ID: milestones\[2\]\.id: a-z, 0-9 y guion, empieza con letra, máx\. 48 \(llegó texto de 6 caracteres\)$/);
  code(()=>draft(x=>{x.alternatives[1].id='b'.repeat(49);}),'INVALID_ID',/alternatives\[1\]\.id: a-z, 0-9 y guion/);
  code(()=>draft(x=>{x.alternatives[1].id=7;}),'INVALID_ID',/alternatives\[1\]\.id: .*\(llegó number\)/);
  code(()=>draft(x=>{x.milestones[1].dependsOn='core';}),'INVALID_DEPENDENCIES',/^INVALID_DEPENDENCIES: milestones\[1\]\.dependsOn: lista de hasta 20 ids de otros hitos de este plan; usa \[\] si no depende de ninguno/);
  code(()=>draft(x=>{x.milestones[1].dependsOn=Array(21).fill('core');}),'INVALID_DEPENDENCIES',/milestones\[1\]\.dependsOn: lista de hasta 20/);
  code(()=>draft(x=>{x.milestones[1].dependsOn=['Core'];}),'INVALID_DEPENDENCIES',/milestones\[1\]\.dependsOn\[0\]: debe ser el id de otro hito \(a-z, 0-9 y guion/);
  code(()=>draft(x=>{x.milestones[1].dependsOn=[1];}),'INVALID_DEPENDENCIES',/milestones\[1\]\.dependsOn\[0\]/);
  code(()=>draft(x=>{x.milestones[1].dependsOn=['core','absent'];}),'INVALID_DEPENDENCIES',/milestones\[1\]\.dependsOn\[1\]: "absent" debe ser el id de OTRO hito/);
  code(()=>draft(x=>{x.milestones[1].dependsOn=['ui'];}),'INVALID_DEPENDENCIES',/milestones\[1\]\.dependsOn\[0\]: "ui"/);
  code(()=>draft(x=>{x.milestones[1].dependsOn=['core','core'];}),'INVALID_DEPENDENCIES',/milestones\[1\]\.dependsOn\[1\]: "core"/);
  code(()=>draft(x=>{x.milestones[0].dependsOn=['ui'];}),'CYCLIC_DEPENDENCY',/milestones: las dependencias forman un ciclo que pasa por "core"/);
  code(()=>draft(x=>{x.alternatives[1]='Go';}),'INVALID_OBJECT',/^INVALID_OBJECT: alternatives\[1\]: debe ser un objeto \{id,technology,rationale,benefits,tradeoffs,sources\} \(llegó texto de 2 caracteres\)$/);
  code(()=>draft(x=>{x.alternatives[0].sources[0]=null;}),'INVALID_OBJECT',/alternatives\[0\]\.sources\[0\]: debe ser un objeto \{title,url,checkedOn\} \(llegó null\)/);
  code(()=>draft(x=>{x.milestones[1]=['ui'];}),'INVALID_OBJECT',/milestones\[1\]: debe ser un objeto \{id,objective,acceptance,dependsOn\} \(llegó una lista\)/);
  code(()=>draft(x=>{x.milestones[0]=Object.create({id:'core'});}),'INVALID_OBJECT',/milestones\[0\]: .*\(llegó object\)/);
  // Estructura general.
  code(()=>draft(x=>{x.milestones=[];}),'INVALID_MILESTONES',/milestones: lista de 1-40 hitos/);
  code(()=>draft(x=>{x.alternatives.pop();}),'INVALID_ALTERNATIVES',/alternatives: lista de 2-12 alternativas/);
  code(()=>draft(x=>{x.alternatives[1].id='a';}),'DUPLICATE_ID',/alternatives\[1\]\.id: "a" está repetido/);
  code(()=>draft(x=>{x.milestones[1].id='core';x.milestones[1].dependsOn=[];}),'DUPLICATE_ID',/milestones\[1\]\.id: "core" está repetido/);
  code(()=>draft(x=>{x.selectedId='c';}),'INVALID_SELECTION',/selectedId: debe ser el id de una de las alternativas \(a, b\)/);
  // Un fallo que no es de validación no se disfraza.
  assert.throws(()=>draftProjectPlan(null),TypeError);
});

test('el brief y sus respuestas siguen estrictos, ahora con ruta y regla',()=>{
  code(()=>answerDiscovery(startDiscovery(IDEA),{goal:'Meta',budget:'x'}),'UNKNOWN_FIELD',/^UNKNOWN_FIELD: answers\.budget: campo desconocido; claves válidas: goal, users, platform, features, data, scale, integrations, constraints, deployment$/);
  code(()=>answerDiscovery(startDiscovery(IDEA),{}),'EMPTY_ANSWERS',/answers: envía al menos una respuesta/);
  code(()=>answerDiscovery(startDiscovery(IDEA),{goal:['a','b']}),'INVALID_TEXT',/answers\.goal: texto de 1-2000 caracteres \(llegó una lista\)/);
  code(()=>answerDiscovery(startDiscovery(IDEA),{goal:'g'.repeat(2001)}),'INVALID_TEXT',/answers\.goal: .*\(llegó texto de 2001 caracteres\)/);
  code(()=>answerDiscovery(startDiscovery(IDEA),'goal'),'INVALID_OBJECT',/answers: debe ser un objeto/);
  code(()=>startDiscovery('corta'),'INVALID_TEXT',/^INVALID_TEXT: idea: texto de 12-2000 caracteres \(llegó texto de 5 caracteres\)$/);
  code(()=>checkBrief({...brief(),extra:1}),'UNKNOWN_FIELD',/brief\.extra: campo desconocido; claves válidas: schema, idea, answers, revision, status; usa el brief tal como lo devolvió el servidor/);
  code(()=>checkBrief({...brief(),answers:{...brief().answers,budget:'x'}}),'UNKNOWN_FIELD',/brief\.answers\.budget/);
  code(()=>checkBrief({...brief(),schema:'v0'}),'INVALID_SCHEMA',/brief\.schema/);
  code(()=>checkBrief({...brief(),revision:-1}),'INVALID_REVISION',/brief\.revision/);
  code(()=>checkBrief({...brief(),idea:7}),'INVALID_TEXT',/brief\.idea/);
  code(()=>checkBrief({...brief(),answers:{...brief().answers,goal:''}}),'INVALID_TEXT',/brief\.answers\.goal/);
  code(()=>checkBrief({...brief(),status:'COLLECTING'}),'INVALID_STATE',/brief\.status/);
  code(()=>checkBrief(null),'INVALID_OBJECT',/brief: debe ser un objeto \{schema,idea,answers,revision,status\} \(llegó null\)/);
  code(()=>nextDiscoveryQuestions(brief(),{limit:9}),'INVALID_LIMIT',/limit: entero de 1 a 5/);
  const partial=answerDiscovery(startDiscovery(IDEA),{goal:'Meta'});
  code(()=>draftProjectPlan({brief:partial,alternatives:options(),selectedId:'a',milestones:steps()}),'DISCOVERY_INCOMPLETE',
    /brief\.answers: faltan respuestas obligatorias \(users, platform, features, data\)/);
  // El brief con una clave de más sigue siendo un error también al pedir el plan.
  code(()=>draft(x=>{x.brief={...x.brief,checkedAt:'x'};}),'UNKNOWN_FIELD',/brief\.checkedAt/);
  assert.deepEqual([...REPORT_KEYS],['ignoredFields','normalized']);
  // Las claves válidas de las respuestas son las de las preguntas del servidor.
  assert.deepEqual(discoveryQuestions().map(q=>q.key),['goal','users','platform','features','data','scale','integrations','constraints','deployment']);
});

const CLIENT='oauth-operator-one';
function workspace(){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const w0=createProjectWorkspace(db,{clientId:CLIENT,idea:IDEA});
  const w1=updateProjectWorkspace(db,{clientId:CLIENT,workspaceId:w0.workspaceId,expectedVersion:0,answers:{
    goal:'Gestionar pedidos y comprobantes',users:'Vendedores y administradores',
    platform:'Web responsive',features:'Pedidos, catálogo y exportación',data:'Sí, información de clientes'}});
  const save=(plan,version=1)=>updateProjectWorkspace(db,{clientId:CLIENT,workspaceId:w0.workspaceId,expectedVersion:version,plan});
  return {db,w1,save,at:{clientId:CLIENT,workspaceId:w0.workspaceId}};
}
const raw=x=>JSON.parse(JSON.stringify(x));

test('zana_workspace_update guarda el plan canónico aunque llegue con avisos o campos de más',()=>{
  const {db,w1,save,at}=workspace();
  try{
    assert.deepEqual(Object.keys(w1),['workspaceId','version','brief','plan','createdAt','updatedAt','archivedAt']);
    const noticed=draftProjectPlan({brief:w1.brief,alternatives:options().map((o,i)=>i?o:{...o,notes:'x',rationale:'r'.repeat(1500)}),
      selectedId:'a',milestones:[{id:'core',objective:'Modelo',acceptance:'Tests'}]},{notices:true});
    assert.deepEqual([noticed.ignoredFields,noticed.normalized],[['alternatives[0].notes'],['alternatives[0].rationale','milestones[0].dependsOn']]);
    // El modelo devuelve la respuesta entera del borrador, con avisos y un par de claves propias.
    const sent={...raw(noticed),comment:'listo',['k'.repeat(90)]:1};
    sent.milestones[0].owner='equipo';           // campo de más dentro del plan
    sent.alternatives[0].rationale='r'.repeat(1500); // el texto original, sin recortar
    const stored=save(sent);
    assert.deepEqual(stored.ignoredFields,['plan.comment','plan.'+'k'.repeat(64),'plan.milestones[0].owner']);
    assert.deepEqual(stored.normalized,['plan.alternatives[0].rationale']);
    assert.deepEqual(Object.keys(stored.plan),PLAN_KEYS);
    assert.equal(stored.plan.digest,noticed.digest);
    assert.equal(stored.plan.alternatives[0].rationale.length,1000);
    // Lo guardado es exactamente el plan canónico: sin avisos, y aprobable por su digest.
    const kept=getProjectWorkspace(db,at);
    assert.deepEqual(kept.plan,raw(draftProjectPlan({brief:w1.brief,alternatives:noticed.alternatives,selectedId:'a',milestones:noticed.milestones})));
    assert.equal('ignoredFields' in kept,false);
    assert.equal(requestPlanApproval(db,{...at,expectedVersion:kept.version}).planDigest,noticed.digest);
    // Un plan limpio responde igual que siempre, sin claves de aviso.
    const clean=save(raw(kept.plan),kept.version);
    assert.deepEqual(Object.keys(clean),Object.keys(w1));
    // Sigue sin aceptarse un digest que no corresponde, un plan que no es objeto o un brief ajeno.
    assert.throws(()=>save({...raw(kept.plan),selectedId:'b'},clean.version),/PLAN_TAMPERED/);
    assert.throws(()=>save([],clean.version),/INVALID_PLAN/);
    assert.throws(()=>save({...raw(kept.plan),brief:{...kept.plan.brief,extra:1}},clean.version),/INVALID_PLAN/);
    // Las respuestas siguen estrictas en el borrador.
    assert.throws(()=>updateProjectWorkspace(db,{...at,expectedVersion:clean.version,answers:{goal:'Otra',budget:'x'}}),/UNKNOWN_FIELD: answers\.budget/);
  }finally{db.close();}
});

test('MCP: zana_project_plan_draft responde con avisos fuera del plan y su descripción nombra los campos',async()=>{
  const f=await remoteFixture();
  try{
    const session=await f.session();
    const started=await f.call('zana_discovery_start',{idea:IDEA},session);
    const answered=await f.call('zana_discovery_answer',{brief:started,answers:{goal:'Organizar pedidos',users:'Comerciantes',
      platform:'Web',features:'Pedidos y cuentas',data:'Datos personales'}},session);
    const alternatives=options();
    alternatives[0].sources=[{title:'TypeScript Handbook',url:'https://www.typescriptlang.org/docs/',checkedAt:'2026-11-10',lang:'en'}];
    alternatives[1].tradeoffs=['Menos reutilización','Otro lenguaje'];
    const plan=await f.call('zana_project_plan_draft',{brief:answered,alternatives,selectedId:'a',
      milestones:[{id:'core',objective:'Modelo',acceptance:'Tests'}]},session);
    assert.equal(plan.error,undefined,plan.error);
    assert.deepEqual(plan.ignoredFields,['alternatives[0].sources[0].lang']);
    assert.deepEqual(plan.normalized,['alternatives[0].sources[0].checkedOn','alternatives[1].tradeoffs','milestones[0].dependsOn']);
    assert.equal(plan.alternatives[1].tradeoffs,'Menos reutilización; Otro lenguaje');
    const {ignoredFields,normalized,...clean}=plan;
    assert.equal(canonicalPlan(clean).digest,plan.digest);
    // El error le dice al modelo qué campo y qué regla, no solo un código.
    const bad=await f.call('zana_project_plan_draft',{brief:answered,alternatives:options(),selectedId:'a',
      milestones:[{id:'Hito Uno',objective:'Modelo',acceptance:'Tests',dependsOn:[]}]},session);
    assert.match(bad.error,/INVALID_ID: milestones\[0\]\.id: a-z, 0-9 y guion, empieza con letra, máx\. 48/);
    // Un plan limpio no trae claves de aviso.
    const tidy=await f.call('zana_project_plan_draft',{brief:answered,alternatives:options(),selectedId:'a',milestones:steps()},session);
    assert.deepEqual(Object.keys(tidy),PLAN_KEYS);
    assert.equal(tidy.approval,'PENDING_AUTHENTICATED_USER');
    // La causa de fondo: el modelo adivinaba los nombres. La tool los trae con un ejemplo que el servidor acepta.
    const server=f.runtime.createServer(async()=>session),client=new Client({name:'plan-draft-fields',version:'1.0'});
    const [ct,st]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st),client.connect(ct)]);
    try{
      const tool=(await client.listTools()).tools.find(t=>t.name==='zana_project_plan_draft');
      for(const name of ['technology','rationale','benefits','tradeoffs','sources','title','url','checkedOn','objective','acceptance','dependsOn','selectedId','ignoredFields','normalized'])
        assert.ok(tool.description.includes(name),'la descripción no nombra '+name);
      const d=tool.description,example=JSON.parse('{'+d.slice(d.indexOf('"alternatives"'),d.indexOf('}]}. Reglas')+3));
      const fromExample=await f.call('zana_project_plan_draft',{brief:answered,...example},session);
      assert.equal(fromExample.error,undefined,fromExample.error);
      assert.deepEqual(Object.keys(fromExample),PLAN_KEYS);
      assert.match(JSON.stringify(tool.inputSchema),/Cada hito: \{id,objective,acceptance,dependsOn\}/);
    }finally{await client.close();await server.close();}
  }finally{await f.cleanup();}
});
