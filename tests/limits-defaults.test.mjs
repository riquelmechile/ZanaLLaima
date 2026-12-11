// Límites por defecto de la vía rápida: presupuesto de líneas del PR 1200,
// tope de corrección 600 y hasta 12 rondas de revisión por misión.
import test from 'node:test';
import assert from 'node:assert/strict';
import {remoteFixture} from './helpers/remote-fixture.mjs';
import {remoteConfig} from '../src/remote-config.mjs';
import {correctionLimit,lineLimit,EXTEND_MAX} from '../src/line-budget.mjs';
import {RANGES,DEFAULT_BUDGET,createBudget} from '../src/budget.mjs';

const file=(filename,additions,deletions=0)=>({filename,additions,deletions,status:'modified'});
const L={ZANA_REVIEWER_LOGIN:'reviewer-bot',ZANA_GITHUB_REPOS:'o/r'};

test('presupuesto de líneas: 1200 por defecto; ZANA_PR_LINE_BUDGET sigue mandando, con el mismo rango y tope de extensión',()=>{
  assert.equal(remoteConfig(L).prLineBudget,1200);
  assert.equal(remoteConfig({...L,ZANA_PR_LINE_BUDGET:''}).prLineBudget,1200);
  assert.equal(remoteConfig({...L,ZANA_PR_LINE_BUDGET:'400'}).prLineBudget,400);
  assert.equal(remoteConfig({...L,ZANA_PR_LINE_BUDGET:'50'}).prLineBudget,50);
  assert.equal(remoteConfig({...L,ZANA_PR_LINE_BUDGET:'5000'}).prLineBudget,5000);
  for(const bad of ['49','5001','1200.5','mil'])
    assert.throws(()=>remoteConfig({...L,ZANA_PR_LINE_BUDGET:bad}),/ZANA_PR_LINE_BUDGET must be an integer 50-5000/,bad);
  assert.equal(EXTEND_MAX,5000);
  assert.equal(lineLimit(null,remoteConfig(L)),1200);
  assert.equal(lineLimit({lineBudgetExtension:{limit:3000}},remoteConfig(L)),3000);
});

test('corrección tras review: min(600, ceil(n/2))',()=>{
  assert.deepEqual([0,1,2,41,400,401,1198,1199,1200,1201,2400,5000].map(correctionLimit),[0,1,1,21,200,201,599,600,600,600,600,600]);
});

test('rondas de revisión: el rango llega a 12 y el valor por defecto del modo stdio no cambia',()=>{
  assert.deepEqual(RANGES.maxReviewRounds,[1,12]);
  assert.equal(Object.isFrozen(RANGES),true);
  assert.equal(DEFAULT_BUDGET.maxReviewRounds,5);
  assert.equal(createBudget().maxReviewRounds,5);
  assert.equal(createBudget({maxReviewRounds:8}).maxReviewRounds,8);
  assert.equal(createBudget({maxReviewRounds:12}).maxReviewRounds,12);
  assert.throws(()=>createBudget({maxReviewRounds:13}),/maxReviewRounds must be an integer between 1 and 12/);
  assert.throws(()=>createBudget({maxReviewRounds:0}),/maxReviewRounds must be an integer between 1 and 12/);
  // El resto de los rangos queda como estaba.
  assert.deepEqual({...RANGES,maxReviewRounds:null},{maxActiveReads:[1,4],maxUnitAttempts:[1,3],maxWorkStarts:[1,300],
    maxLeaseSeconds:[5,3600],maxResultBytes:[1024,65536],maxReviewRounds:null,maxMissionSeconds:[60,604800]});
});

test('servidor sin ZANA_PR_LINE_BUDGET: un PR de 1200 líneas pasa y uno de 1201 es OVER_LINE_BUDGET',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId}=await f.authorReady();
    f.api.state.pullFiles[7]=[file('package-lock.json',5000),file('src/a.mjs',800,400)];
    const ok=await f.call('zana_review_request',{missionId},author);
    assert.equal(ok.error,undefined,ok.error);
    assert.deepEqual(ok.lineBudget,{limit:1200,lines:1200,lockfileLines:5000,files:2,over:false});
    f.api.state.pullFiles[7]=[file('src/a.mjs',800,401)];
    const over=await f.call('zana_review_request',{missionId},author);
    assert.match(over.error,/^OVER_LINE_BUDGET: el PR cambia 1201 líneas .* presupuesto es 1200/);
  }finally{await f.cleanup();}
});
