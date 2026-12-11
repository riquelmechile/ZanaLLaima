// Etapa B, ronda de corrección 3: tests negativos de los P1.
import test from 'node:test';
import assert from 'node:assert/strict';
import {remoteFixture,readDiff,sha,sleep} from './helpers/remote-fixture.mjs';
import {remoteRead,remoteWrite,readState} from '../src/store.mjs';

const clean=lens=>({lens,findings:[],evidence:['read every page']});
const blocker={lens:'risk',findings:[{severity:'BLOCKER',location:'src/sum.mjs:3',evidence:'returns a-b',origin:'INTRODUCED'}],evidence:['diff']};
const outcome=x=>({success:true,summary:'done on '+x,evidence:['head '+x]});
async function lenses(f,ticket,s,risk=clean('risk')){
  assert.equal((await f.call('zana_review_claim',{ticket},s)).state,'CLAIMED');
  await readDiff(f.call,ticket,s);
  for(const l of [risk,clean('readability'),clean('reliability'),clean('resilience')])
    assert.equal((await f.call('zana_review_lens_submit',{ticket,...l},s)).error,undefined);
}
const finalize=(f,ticket,s)=>f.call('zana_review_finalize',{ticket,execution:'PARALLEL_SUBAGENTS'},s);
async function complete(f,author,packet){
  const r=await f.call('zana_complete_unit',{unitId:packet.unitId,token:packet.token,leaseGeneration:packet.leaseGeneration,outcome:outcome(sha('a'))},author);
  assert.equal(r.error,undefined,r.error);
}

test('P1-A: zana_review_request refuses while a code unit is still RUNNING, and correction next includes zana_complete_unit',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId,packet}=await f.authorReady({complete:false});
    // Vía rápida (0.11): la sesión autora ya no recibe UNIT_STILL_RUNNING; con checks verdes el
    // servidor completa la unidad y emite el ticket. Otra sesión sigue sin poder completarla.
    const stranger=await f.call('zana_review_request',{missionId},await f.session());
    assert.match(stranger.error??'',/UNIT_STILL_RUNNING/,'W3 order: a session that does not hold the unit cannot skip it');
    const t=await f.call('zana_review_request',{missionId},author);
    assert.equal(t.error,undefined,t.error);
    assert.deepEqual(t.completedUnits,[packet.unitId]);
  }finally{await f.cleanup();}
});

test('P1-A: the next step of zana_correction_start follows the skill order',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId,packet}=await f.authorReady({complete:false});
    await complete(f,author,packet);
    const t=await f.call('zana_review_request',{missionId},author);
    const s=await f.session();
    await lenses(f,t.ticket,s,blocker);
    assert.equal((await finalize(f,t.ticket,s)).event,'REQUEST_CHANGES');
    const corr=await f.call('zana_correction_start',{missionId},author);
    assert.equal(corr.error,undefined,corr.error);
    const next=String(corr.next);
    const order=['zana_start_batch','zana_checks_','zana_complete_unit','zana_review_request'].map(x=>next.indexOf(x));
    assert.ok(order.every(i=>i>=0),'next must name every step: '+next);
    assert.deepEqual([...order].sort((a,b)=>a-b),order,'next must keep the skill order: '+next);
    const unit=(await readState()).units.find(u=>u.id===corr.unitId);
    assert.match(unit?.instruction??'',/zana_complete_unit/,'the correction unit instruction names zana_complete_unit');
  }finally{await f.cleanup();}
});

test('P1-B: a ticket superseded while its finalize waits on GitHub never revives nor enables the merge',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId,packet}=await f.authorReady({complete:false});
    await complete(f,author,packet);
    const t1=await f.call('zana_review_request',{missionId},author);
    const s1=await f.session();
    await lenses(f,t1.ticket,s1);
    // While t1's finalize is inside the GitHub call, the author asks for a new
    // ticket (same SHA: t1 is superseded) and a second reviewer requests changes.
    const gh=f.runtime.reviewerGithub,real=gh.createReview.bind(gh);
    let second=null,t2=null;
    const runSecond=async()=>{
      t2=t2??await second;
      assert.equal(t2.error,undefined,t2.error);
      const s2=await f.session('gpt-c','zc_other');
      await lenses(f,t2.ticket,s2,blocker);
      assert.equal((await finalize(f,t2.ticket,s2)).event,'REQUEST_CHANGES');
    };
    let raced=false;
    gh.createReview=async(...a)=>{
      if(!second){
        second=f.call('zana_review_request',{missionId},author);
        // Either request() runs now (no serialization) or it waits for this finalize.
        const settled=await Promise.race([second.then(x=>x),sleep(300).then(()=>null)]);
        if(settled){t2=settled;raced=true;await runSecond();}
      }
      return real(...a);
    };
    const r1=await finalize(f,t1.ticket,s1);
    if(!raced&&second)await runSecond();
    gh.createReview=real;
    assert.equal(raced,false,'superseding a ticket waits for the publication in progress of the same mission');
    const rows=await remoteRead(db=>db.prepare('SELECT ticket_id,state,verdict,created_at,finalized_at FROM review_tickets WHERE mission_id=? ORDER BY created_at').all(missionId));
    assert.equal(rows.length,2);
    const [a,b]=rows;
    if(a.state==='FINALIZED'){
      assert.ok(Date.parse(a.finalized_at)<=Date.parse(b.created_at),
        'a ticket superseded before its finalize ended must not end FINALIZED (it revived)');
    }else{
      assert.notEqual(r1.state,'FINALIZED');
    }
    const ds=await f.call('zana_delivery_status',{missionId},author);
    assert.equal(ds.ready,false,'the current ticket requested changes: no merge');
    assert.equal((await f.call('zana_merge',{missionId},author)).state,'NOT_READY');
  }finally{await f.cleanup();}
});

test('P1-B: finalize revalidates the ticket in the DB before publishing and never publishes or revives a superseded one',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId,packet}=await f.authorReady({complete:false});
    await complete(f,author,packet);
    const gh=f.runtime.reviewerGithub;
    const realReviews=gh.pullReviews.bind(gh),realCreate=gh.createReview.bind(gh),realStatus=gh.createStatus.bind(gh);
    let created=0,statuses=[];
    gh.createReview=async(...a)=>{created++;return realCreate(...a);};
    gh.createStatus=async(repo,commit,s)=>{statuses.push(s.state);return realStatus(repo,commit,s);};
    // (a) Superseded (ABANDONED by another process) before the publication: nothing is published.
    const t1=await f.call('zana_review_request',{missionId},author);
    const s1=await f.session();
    await lenses(f,t1.ticket,s1);
    gh.pullReviews=async(...a)=>{
      await remoteWrite(db=>db.prepare("UPDATE review_tickets SET state='ABANDONED' WHERE mission_id=?").run(missionId));
      return realReviews(...a);
    };
    const r1=await finalize(f,t1.ticket,s1);
    gh.pullReviews=realReviews;
    assert.equal(created,0,'a superseded ticket must not publish');
    assert.notEqual(r1.state,'FINALIZED');
    assert.equal((await remoteRead(db=>db.prepare('SELECT state FROM review_tickets WHERE mission_id=?').all(missionId)))[0].state,'ABANDONED');
    // (b) Superseded while GitHub publishes: the state is not revived, no zana/4r success, inconsistency audited.
    await remoteWrite(db=>db.prepare("UPDATE review_tickets SET operator_released=1 WHERE mission_id=?").run(missionId));
    const t2=await f.call('zana_review_request',{missionId},author);
    assert.equal(t2.error,undefined,t2.error);
    const s2=await f.session();
    await lenses(f,t2.ticket,s2);
    gh.createReview=async(...a)=>{
      created++;
      await remoteWrite(db=>db.prepare("UPDATE review_tickets SET state='ABANDONED' WHERE state='FINALIZING'").run());
      return realCreate(...a);
    };
    const r2=await finalize(f,t2.ticket,s2);
    const row=(await remoteRead(db=>db.prepare('SELECT * FROM review_tickets WHERE mission_id=? ORDER BY created_at DESC').all(missionId)))[0];
    assert.equal(row.state,'ABANDONED','the UPDATE to FINALIZED must be conditional');
    assert.notEqual(r2.state,'FINALIZED');
    assert.ok(!statuses.includes('success'),'no zana/4r success for a superseded ticket');
    const audit=await remoteRead(db=>db.prepare("SELECT outcome FROM remote_audit WHERE mission_id=? AND outcome='INCONSISTENT'").all(missionId));
    assert.equal(audit.length,1,'a publication of a superseded ticket is audited');
    assert.equal((await f.call('zana_delivery_status',{missionId},author)).ready,false);
  }finally{await f.cleanup();}
});

test('P1-B: every state change of finalize is conditional (ticket abandoned during the GitHub reads or the status)',async()=>{
  for(const when of ['verdict','newer','newer-later','status']){
    const f=await remoteFixture();
    try{
      const {author,missionId}=await f.authorReady();
      const t=await f.call('zana_review_request',{missionId},author);
      const s=await f.session();
      await lenses(f,t.ticket,s);
      const gh=f.runtime.reviewerGithub;
      let created=0;const realCreate=gh.createReview.bind(gh),realStatus=gh.createStatus.bind(gh);
      gh.createReview=async(...a)=>{created++;return realCreate(...a);};
      const realVerdict=f.runtime.checks.verdict;
      if(when==='verdict')f.runtime.checks.verdict=async(...a)=>{
        await remoteWrite(db=>db.prepare("UPDATE review_tickets SET state='ABANDONED' WHERE mission_id=?").run(missionId));
        return realVerdict(...a);};
      if(when==='newer')f.runtime.checks.verdict=async(...a)=>{
        const at=new Date(Date.now()+1000).toISOString();
        await remoteWrite(db=>db.prepare("INSERT INTO review_tickets(ticket_id,code_hash,mission_id,repo,pr_number,sha,author_session,created_at,expires_at,state,updated_at) VALUES('newer','h-newer',?,'o/r',7,?,?,?,?,'OPEN',?)")
          .run(missionId,sha('a'),author.sessionId,at,at,at));
        return realVerdict(...a);};
      const realReviews=gh.pullReviews.bind(gh);
      if(when==='newer-later')gh.pullReviews=async(...a)=>{
        const at=new Date(Date.now()+1000).toISOString();
        await remoteWrite(db=>db.prepare("INSERT OR IGNORE INTO review_tickets(ticket_id,code_hash,mission_id,repo,pr_number,sha,author_session,created_at,expires_at,state,updated_at) VALUES('newer2','h-newer2',?,'o/r',7,?,?,?,?,'OPEN',?)")
          .run(missionId,sha('a'),author.sessionId,at,at,at));
        return realReviews(...a);};
      if(when==='status')gh.createStatus=async(...a)=>{
        await remoteWrite(db=>db.prepare("UPDATE review_tickets SET state='ABANDONED' WHERE state='FINALIZING'").run());
        return realStatus(...a);};
      const r=await finalize(f,t.ticket,s);
      f.runtime.checks.verdict=realVerdict;
      const row=(await remoteRead(db=>db.prepare('SELECT * FROM review_tickets WHERE mission_id=? ORDER BY created_at').all(missionId)))[0];
      assert.notEqual(r.state,'FINALIZED',when);
      if(when==='verdict'){assert.equal(row.state,'ABANDONED','not revived to FINALIZING');assert.equal(created,0);}
      if(when==='newer'){assert.equal(row.state,'CLAIMED','a superseded ticket is not moved to FINALIZING');assert.equal(created,0);}
      if(when==='newer-later'){assert.equal(created,0,'superseded after FINALIZING: nothing is published');assert.equal(row.state,'FINALIZING');}
      if(when==='status'){
        assert.equal(row.state,'ABANDONED','the final UPDATE is conditional');
        assert.equal(r.inconsistent,true);
        assert.equal((await remoteRead(db=>db.prepare("SELECT COUNT(*) n FROM remote_audit WHERE outcome='INCONSISTENT'").get())).n,1);
      }
    }finally{await f.cleanup();}
  }
});

test('P1-B: the merge authority is the current ticket, not any APPROVE on the SHA',async()=>{
  const f=await remoteFixture();
  try{
    const {author,missionId}=await f.authorReady();
    const t1=await f.call('zana_review_request',{missionId},author);
    const s=await f.session();
    await lenses(f,t1.ticket,s);
    assert.equal((await finalize(f,t1.ticket,s)).event,'APPROVE');
    assert.equal((await f.call('zana_delivery_status',{missionId},author)).ready,true);
    // A newer ticket on the same SHA (allowed after an APPROVE) is now the authority.
    assert.equal((await f.call('zana_review_request',{missionId},author)).error,undefined);
    const ds=await f.call('zana_delivery_status',{missionId},author);
    assert.equal(ds.ready,false);
    assert.ok(ds.blockers.some(b=>/Current review ticket: OPEN/.test(b)),JSON.stringify(ds.blockers));
    assert.equal((await f.call('zana_merge',{missionId},author)).state,'NOT_READY');
  }finally{await f.cleanup();}
});
