import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {replaySwissRounds} from '../../tools/research/replay-h2-swiss-rounds.mjs';

const plan={editionId:'1',stageId:'2',expectedMeetings:2,bestOf:3,rounds:[{round:1},{round:2}]};
const at=n=>new Date(Date.UTC(2026,11,2,n)).toISOString();
const a={matchId:'11',editionId:'1',stageId:'2',round:1,bestOf:3,scheduledAt:at(10),
  paired:true,teamCount:2,pair:'101/102'};
const b={...a,matchId:'12',pair:'103/104'};
const single={...a,teamCount:1,paired:false,pair:null,singleTeamId:'102'};
const page=(n,...matches)=>({fetchedAt:at(n),recordedAt:at(n),pageRows:20,matches});
const first=(...pages)=>replaySwissRounds(plan,pages).rounds[0];
const full=page(5,a,b);

test('one receipt must show all pairs, no union, early speculative ID is discarded',()=>{
  const partial=[page(1,{...a,matchId:'17'}),page(2,b),page(3,single,b),page(4,a,{...b,round:2})];
  assert.equal(first(...partial).status,'awaiting_pairs');
  const r=first(full,...partial);
  assert.equal(r.waitingWithPairs,4);
  assert.equal(r.pairsPreviouslySeenUnderOtherIds,1);
  assert.deepEqual(r.frozen,first(full).frozen);
  assert.equal(r.status,'frozen');
  assert.equal(replaySwissRounds(plan,[full]).rounds[1].status,'not_observed');
  assert.equal(first(page(5,b,{...a,pair:'102/101'})).frozen.sha256,r.frozen.sha256);
});

test('wrong count, unknown round, repeated team or wrong format cannot freeze',()=>{
  for (const rows of [[a,b,{...a,matchId:'13',pair:'105/106'}],
    [a,b,{...a,matchId:'14',round:null}], [a,{...b,pair:'104/101'}],[a,{...b,bestOf:1}]]) {
    assert.equal(first(page(4,...rows)).frozen,null);
  }
  assert.throws(()=>first(page(4,a,a)),/inconsistent_page/);
  assert.throws(()=>first(page(4,{...a,pair:'102/102'})),/self_pair/);
  assert.throws(()=>first(page(4,{...single,paired:true})),/inconsistent_participants/);
  assert.throws(()=>replaySwissRounds({...plan,rounds:[{round:1},{round:1}]},[]),/duplicate_round/);
});

test('late receipt and rescheduling cannot extend a previously seen bound or a preset cutoff',()=>{
  const later=page(9,{...a,scheduledAt:at(12)},{...b,scheduledAt:at(13)});
  const onDeadline={...later,recordedAt:at(10)};
  for (const p of [onDeadline,{...later,recordedAt:at(11)}]) {
    const r=first(page(1,single),p);
    assert.equal(r.cutoffAt,at(10));
    assert.equal(r.status,'deadline_missed');
    assert.equal(r.frozen,null);
  }
  const stricter={...plan,rounds:[{round:1,cutoffAt:at(5)}]};
  assert.equal(replaySwissRounds(stricter,[full]).rounds[0].status,'deadline_missed');
  assert.equal(first(page(1,single),later).status,'frozen');
  assert.equal(first(page(1,single),page(10)).status,'deadline_missed');
});

test('partial observations never erase the frozen round or manufacture an opponent change',()=>{
  const r=first(full,page(6,single),page(7),page(8,b),page(9,a,b),page(10));
  assert.equal(r.status,'frozen');
  assert.deepEqual(r.frozen,first(full).frozen);
  assert.equal(r.subsequentPagesBeforeCutoff,4);
  assert.equal(r.incompletePagesBeforeCutoff,3);
  assert.deepEqual(r.changes,[]);
});

test('visible contradictions require review even when the original page returns',()=>{
  for (const [replacement,reason] of [[{...a,pair:'101/105'},'opponent_changed'],
    [{...single,singleTeamId:'105'},'opponent_changed'],[{...a,scheduledAt:at(11)},'time_changed'],
    [{...a,bestOf:5},'format_changed'],[{...a,matchId:'17'},'unexpected_id'],
    [{...a,round:null},'round_changed']]) {
    const r=first(full,page(6,replacement),page(7,replacement),page(8,a,b));
    assert.equal(r.status,'review_required');
    assert.deepEqual(r.frozen,first(full).frozen);
    assert.deepEqual(r.changes,[{matchId:replacement.matchId,reason,firstRecordedAt:at(6),beforeCutoff:true}]);
  }
  assert.equal(first(full,page(6,{...a,pair:b.pair},{...b,pair:a.pair})).changes.length,2);
});

test('a frozen ID cannot enter another round, later changes have a separate time bucket',()=>{
  const r=replaySwissRounds(plan,[full,page(6,{...a,round:2},{...b,round:2}),
    page(7,{...b,scheduledAt:at(12)}),page(10,{...b,scheduledAt:at(12)})]);
  assert.equal(r.frozenMeetings,2);
  assert.equal(r.rounds[1].frozen,null);
  assert.deepEqual(r.rounds[0].changes.filter(c=>c.reason==='time_changed').map(c=>c.beforeCutoff),[true,false]);
  assert.equal(JSON.stringify(r).includes('101/102'),false);
});

test('reject wrong stage, outcomes, invalid IDs, ambiguous clocks and late rows',()=>{
  for (const changed of [{editionId:'3'},{stageId:'4'},{winner:'101'},{matchId:11},{matchId:'01'},
    {scheduledAt:at(5)},{pair:'101/0'}]) assert.throws(()=>first(page(5,{...a,...changed},b)));
  assert.throws(()=>first({...full,recordedAt:at(4)}),/stale_or_duplicate_capture/);
  assert.throws(()=>first(full,full),/stale_or_duplicate_capture/);
  assert.throws(()=>first(full,{...page(2,a),recordedAt:at(6)}),/stale_or_duplicate_capture/);
});

test('offline replay agrees with retrospective Swiss evidence without enabling collection',()=>{
  const read=name=>JSON.parse(readFileSync(new URL('../../docs/evidence/h2-swiss-'+name+'-20261219.json',import.meta.url)));
  const report=read('round-replay'),audit=read('continuity');
  assert.equal(report.plan.expectedMeetings,12);
  assert.equal(report.pageCount,2112);
  assert.equal(report.frozenMeetings,60);
  assert.equal(report.rounds[0].status,'not_observed');
  assert.equal(report.rounds[4].waitingWithPairs,6);
  assert.deepEqual(report.rounds.slice(1).map(r=>r.pairsPreviouslySeenUnderOtherIds),[0,0,0,5,0]);
  for (const row of audit.rounds) {
    const r=report.rounds.find(m=>m.round===row.roundHint);
    assert.equal(r.frozen.recordedAt,row.firstRecordedTogether);
    assert.equal(r.cutoffAt,row.earliestListedStart);
    assert.equal(r.subsequentPagesBeforeCutoff,row.subsequentPages);
    assert.equal(r.incompletePagesBeforeCutoff,row.incompletePages);
  }
  const changes=report.rounds.flatMap(r=>r.changes);
  assert.equal(changes.length,7);
  assert(changes.every(c=>!c.beforeCutoff && c.reason==='time_changed'));
  for (const key of ['registrationPerformed','identityIndependentlyVerified','collectionAllowed','scoringAllowed','activationAllowed'])
    assert.equal(report[key],false);
});
