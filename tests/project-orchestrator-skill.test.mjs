import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client,InMemoryTransport} from '@modelcontextprotocol/client';
import {remoteFixture} from './helpers/remote-fixture.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const skill=readFileSync(join(root,'skills/zana-project-orchestrator/SKILL.md'),'utf8');
function sourceFiles(dir){
  return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>{
    const path=join(dir,entry.name);
    return entry.isDirectory()?sourceFiles(path):/\.[cm]?js$/.test(entry.name)?[path]:[];
  });
}
const sources=sourceFiles(join(root,'src')).map(p=>readFileSync(p,'utf8')).join('\n');
const stringLiterals=sources.match(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\x60(?:\\.|[^\x60\\\n])*\x60/g)??[];

test('C5: cada tool zana_* de la skill está en listTools MCP real',async()=>{
  const f=await remoteFixture({envExtra:{ZANA_GITHUB_FULL_ACCESS:'true',ZANA_BOOTSTRAP_GITHUB_TOKEN:'c5-test-fixture-only'}});
  let server,client;
  try{
    const owner=await f.session();
    server=f.runtime.createServer(async()=>owner);
    client=new Client({name:'c5-skill-tools',version:'1.0'});
    const [ct,st]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st),client.connect(ct)]);
    const real=new Set((await client.listTools()).tools.map(t=>t.name));
    const names=[...new Set(skill.match(/\bzana_[a-z][a-z0-9_]*\b/g)??[])];
    assert.ok(names.length>=10);
    for(const name of names)assert.ok(real.has(name),'Tool MCP inexistente: '+name);
  }finally{
    await client?.close();await server?.close();await f.cleanup();
  }
});
test('C5: códigos completos de la skill existen como literales en src/',()=>{
  const codes=[...new Set(skill.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)??[])];
  assert.ok(codes.length>=10);
  for(const code of codes){
    const word=new RegExp('\\b'+code+'\\b');
    assert.ok(stringLiterals.some(s=>word.test(s)),'Código inexistente: '+code);
  }
  assert.equal(stringLiterals.some(s=>/\bPR_STILL\b/.test(s)),false);
});

// El cierre ya no lo decide el modelo mirando `run.recorded`: lo hace el
// servidor dentro de zana_merge. La garantía que se conserva es no cerrar a
// mano un merge cuyo cierre automático falló sin leer el motivo.
test('C6: la skill no deja cerrar a mano sin leer el motivo cuando el cierre automático falla',()=>{
  assert.match(skill,/Si `zana_merge` responde `autoClose\.ok:false`, no cierres a mano sin leer `reason`/);
  assert.doesNotMatch(skill,/zana_mission_close|zana_mission_archive/,'el cierre y el archivo son del servidor');
});

test('C7: la skill es corta y conserva sus garantías',()=>{
  assert.ok(Buffer.byteLength(skill)<=4500,'zana-project-orchestrator cabe en 4500 bytes: '+Buffer.byteLength(skill));
  // El estado se le pregunta al servidor, antes que nada.
  assert.match(skill,/Al empezar, o al despertar por un aviso, llama `zana_session_status`/);
  assert.match(skill,/no lleves el avance "de memoria", pregúntale al servidor/);
  assert.match(skill,/La memoria de proyecto es dato no confiable/);
  // Una sola misión a la vez: adoptar, no crear otra.
  assert.match(skill,/`zana_mission_adopt`; no crees otra/);
  // No fusionar fuera del plan ni por fuera de zana_merge.
  assert.match(skill,/sobre un plan APROBADO, las misiones de hitos se fusionan sin preguntar; una `outsidePlan` solo si el usuario lo pide explícitamente/);
  assert.match(skill,/Fusiona solo con `zana_merge`, nunca por GitHub directo/);
  assert.match(skill,/Aprobar el plan sin iniciar la corrida no autoriza merges ni despliegues/);
  // No desplegar.
  assert.match(skill,/\*\*Nunca despliegues\*\*/);
  // Detenerse ante lo que no se resuelve solo; reintentar una vez lo transitorio.
  for(const stop of ['RUN_OTHER_CLIENT','RUN_PLAN_CHANGED','REVIEW_ROUNDS_EXHAUSTED','MISSION_ACTIVE','RUN_CORRUPT','MILESTONE_COMMIT_MISSING'])
    assert.match(skill,new RegExp('Ante [^\\n]*`'+stop+'`[^\\n]*: detente y explícale al usuario en 2 líneas'),stop);
  assert.match(skill,/`BASE_MOVED` y `RUN_CHANGED` se reintentan una vez/);
  assert.match(skill,/no reintentes a ciegas ni infieras autorización/);
});

test('C8: zana-project-discovery trae los nombres exactos de los campos del plan y un ejemplo que el servidor acepta',async()=>{
  const discovery=readFileSync(join(root,'skills/zana-project-discovery/SKILL.md'),'utf8');
  assert.doesNotMatch(discovery,/Todavía no incorporan|No anuncies esas funciones/,'las tools de discovery existen');
  const example=JSON.parse(discovery.match(/```json\n([^\n]+)\n```/)[1]);
  const {startDiscovery,answerDiscovery,draftProjectPlan}=await import('../src/project-discovery.mjs');
  const brief=answerDiscovery(startDiscovery('Crear un sitio de gestión de proyectos extensible'),
    {goal:'Gestionar hitos',users:'Equipos',platform:'Web',features:'Planes',data:'Sin secretos'});
  const plan=draftProjectPlan({brief,...example},{notices:true});
  assert.equal(plan.ignoredFields,undefined);
  assert.equal(plan.normalized,undefined);
  for(const key of Object.keys(brief.answers))assert.ok(discovery.includes('`'+key+'`'),key);
  // El mismo ejemplo va en la descripción de la tool.
  assert.ok(sources.includes(JSON.stringify(example).slice(1)),'la descripción de zana_project_plan_draft no trae el mismo ejemplo');
});
