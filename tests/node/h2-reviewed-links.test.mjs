import test from 'node:test';
import assert from 'node:assert/strict';
import {compareFissureLinks,meetingDigest} from '../../tools/research/review-h2-card-links.mjs';

const at=n=>new Date(Date.UTC(2027,0,7,n)).toISOString();
const key='fissure-2027-january';
const fixture=()=>{
  const references=['9007199254740993','9007199254740994'].map((matchId,i)=>({
    matchId,editionId:'11',stageId:'111',status:'not_started',bestOf:3,scheduledAt:'2027-01-09T12:00:00.000Z',
    teamIds:i ? ['3','4'] : ['1','2']
  }));
  const ids=references.map(r=>r.matchId);
  const document={url:'https://fissure.pro/events/synthetic-january',sourceSha256:'a'.repeat(64),observedAt:at(1)};
  const original={reviewedCard:true,reviewFileSha256:'b'.repeat(64),draft:{
    status:'explicit_links_required',cycleSha256:'c'.repeat(64),cycleCheckedAt:at(2),
    cards:[{document,receiptSha256:'d'.repeat(64),cutoffAt:at(8)}],
    providerChecklist:{editionId:'11',references,needsExplicitLink:ids}
  }};
  const current=structuredClone(original);
  current.draft.cycleCheckedAt=at(5);
  current.draft.cycleSha256='e'.repeat(64);
  const review={key,...document,editionId:'11',publication:'complete_main_event',
    fixtures:references.map(({bestOf,scheduledAt,teamIds,stageId},i)=>({
      slot:'row-'+i,bestOf,scheduledAt,teamIds:[...teamIds].reverse(),stageId
    }))};
  const approval={format:'h2-fissure-reviewed-links-v1',key,cycleSha256:original.draft.cycleSha256,
    reviewedAt:at(3),links:ids.map((meetingId,i)=>({meetingId,slot:'row-'+i}))};
  const compare=()=>compareFissureLinks(original,current,review,approval);
  return {original,current,review,approval,compare,ids};
};

test('explicit links handle concurrent starts, team order and decimal IDs without mutating evidence',()=>{
  const {original,current,review,approval,compare,ids}=fixture();
  current.draft.providerChecklist.references.reverse();
  review.fixtures.reverse();
  approval.links.reverse();
  const before=JSON.stringify([original,current,review,approval]);
  assert.deepEqual(compare(),{reason:'all_links_confirmed',confirmed:ids,pending:[]});
  assert.equal(JSON.stringify([original,current,review,approval]),before);
  approval.links.pop();
  assert.deepEqual(compare(),{reason:'links_pending',confirmed:[ids[1]],pending:[ids[0]]});
});

test('both the original and the current snapshot must agree with the explicit organizer slot',()=>{
  for (const change of [{stageId:'112'},{scheduledAt:'2027-01-09T12:01:00Z'},{bestOf:1},
    {teamIds:['1']},{teamIds:['1','5']}]) {
    for (const source of ['original','current','review']) {
      const f=fixture();
      const rows=source==='review' ? f.review.fixtures : f[source].draft.providerChecklist.references;
      Object.assign(rows[0],change);
      assert.deepEqual(f.compare().pending,[f.ids[0]]);
    }
  }
  const f=fixture();
  f.approval.links.reverse();
  f.approval.links.forEach((v,i)=>{v.slot='row-'+i;});
  assert.deepEqual(f.compare().pending,f.ids);
  f.approval.links[0].meetingId='77';
  assert.deepEqual(f.compare().pending,f.ids);
});

test('unavailable correlations keep ID-only rows pending without an exact provider digest',()=>{
  const {current,compare,ids}=fixture();
  const live=current.draft.providerChecklist;
  const [a,b]=live.references;
  live.references=null;
  assert.deepEqual(compare().pending,ids);
  current.reviewOnlyHashes={[a.matchId]:meetingDigest(a),[b.matchId]:meetingDigest({...b,bestOf:5})};
  assert.deepEqual(compare().confirmed,[ids[0]]);
  assert.deepEqual(compare().pending,[ids[1]]);
  current.draft.providerChecklist=null;
  assert.equal(compare().pending,null);
});

test('changing the archived card, edition, reviewed bytes or eligibility cannot carry approval',()=>{
  for (const mutate of [
    f=>{f.current.draft.cards[0].receiptSha256='1'.repeat(64);},
    f=>{f.current.reviewFileSha256='2'.repeat(64);},
    f=>{f.current.draft.providerChecklist.editionId='12';},
    f=>{f.current.draft.status='review_candidates';},
    f=>{f.current.reviewedCard=false;},
    f=>{f.original.reviewedCard=false;},
    f=>{f.review.publication='partial';},
    f=>{f.review.sourceSha256='3'.repeat(64);},
    f=>{f.review.url='https://fissure.pro/events/other';},
    f=>{f.review.editionId='22';}
  ]) {
    const f=fixture();
    mutate(f);
    assert.deepEqual(f.compare().pending,f.ids);
  }
});

test('reject duplicate or forged links, foreign events and approval outside the original clock',()=>{
  for (const mutate of [
    f=>{f.approval.links[0].slot='row-1';},
    f=>{f.approval.links[1].meetingId=f.ids[0];},
    f=>{f.review.fixtures[1].slot='row-0';},
    f=>{f.approval.cycleSha256='4'.repeat(64);},
    f=>{f.approval.key='dreamleague-31';},
    f=>{f.approval.links[0].meetingId=1000;},
    f=>{f.approval.links[0].winner='1';}
  ]) {
    const f=fixture();
    mutate(f);
    assert.throws(f.compare);
  }
  for (const mutate of [
    f=>{f.approval.reviewedAt=at(1);},
    f=>{f.approval.reviewedAt=at(6);},
    f=>{f.current.linkCheckedAt=at(4);},
    f=>{f.current.linkCheckedAt=at(8);},
    f=>{f.current.watchCheckedAt=at(-20);},
    f=>{f.current.draft.cycleCheckedAt=at(1); f.current.linkCheckedAt=at(5);},
    f=>{f.original.watchCheckedAt=at(2); f.current.watchCheckedAt=at(1);},
    f=>{f.current.draft.cycleCheckedAt=at(8);}
  ]) {
    const f=fixture();
    mutate(f);
    assert.equal(f.compare().reason,'outside_review_window');
    assert.deepEqual(f.compare().confirmed,[]);
  }
});
