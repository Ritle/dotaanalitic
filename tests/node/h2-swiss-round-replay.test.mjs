import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {replaySwissRounds,reviewSwissRevisions} from '../../tools/research/replay-h2-swiss-rounds.mjs';
import {bindRound,freezeRounds,screenRoundMembership} from '../../tools/research/rehearse-h2-rounds.mjs';
import {freezeAt,publication,roundFixture} from '../fixtures/h2-rounds.mjs';
import {syntheticBindings} from '../fixtures/h2-joint-exclusions.mjs';

const plan={editionId:'1',stageId:'2',expectedMeetings:2,bestOf:3,rounds:[{round:1},{round:2}]};
const at=n=>new Date(Date.UTC(2026,11,2,n)).toISOString();
const a={matchId:'11',editionId:'1',stageId:'2',round:1,bestOf:3,scheduledAt:at(10),
  paired:true,teamCount:2,pair:'101/102'};
const b={...a,matchId:'12',pair:'103/104'};
const single={...a,teamCount:1,paired:false,pair:null,singleTeamId:'102'};
const page=(n,...matches)=>({fetchedAt:at(n),recordedAt:at(n),pageRows:20,matches});
const first=(...pages)=>replaySwissRounds(plan,pages).rounds[0];
const full=page(5,a,b);
const review=(...updates)=>reviewSwissRevisions(plan,[full,...updates]).rounds[0];

test('a provider-only time revision preserves the selection and needs independent confirmation',()=>{
  const moved={...a,pair:'102/101',scheduledAt:at(12)};
  const result=reviewSwissRevisions(plan,[page(7,moved),full,page(6,moved),page(8)]);
  const r=result.rounds[0];
  assert.equal(result.organizerConfirmation,'missing');
  assert.equal(result.selectionChanged,false);
  assert.equal(result.frozenMeetings,2);
  assert.equal(r.status,'review_required');
  assert.deepEqual(r.frozen,first(full).frozen);
  assert.equal(r.cutoffAt,at(10));
  assert.equal(r.reviews.length,1);
  assert.equal(r.reviews[0].classification,'time_only');
  assert.equal(r.reviews[0].originalScheduledAt,at(10));
  assert.equal(r.reviews[0].history.length,1);
  assert.equal(JSON.stringify(result).includes('101/102'),false);
  for (const key of ['identityIndependentlyVerified','registrationPerformed','collectionAllowed','scoringAllowed','activationAllowed'])
    assert.equal(result[key],false);
  assert.throws(()=>review({...page(7,moved),organizerConfirmation:'verified'}));
});

test('separate round and meeting deadlines use receipt time even on a second delay',()=>{
  const late={...b,scheduledAt:at(14)};
  const initial=page(5,a,late);
  const next=page(11,{...late,scheduledAt:at(17)});
  const final={...page(13,{...late,scheduledAt:at(15)}),recordedAt:at(14)};
  const result=reviewSwissRevisions(plan,[initial,next,final]);
  const r=result.rounds[0];
  assert.equal(r.cutoffAt,at(10));
  assert.deepEqual(r.frozen,first(initial).frozen);
  assert.deepEqual(r.reviews[0].history.map(h=>[h.previous,h.scheduledAt,h.beforeRoundCutoff,
    h.beforeOriginalStart,h.beforePreviousStart]),[
    [at(14),at(17),false,true,true],[at(17),at(15),false,false,true]
  ]);
  assert.equal(result.counts.atOrAfterOriginalStart,1);
  assert.equal(result.counts.atOrAfterRoundCutoff,2);
});

test('an earlier listing, a gap and a return to the original time retain both changes',()=>{
  const earlier={...a,scheduledAt:at(8)};
  const r=review(page(6,earlier),page(7),page(8,a),page(9,a));
  assert.deepEqual(r.reviews[0].history.map(h=>[h.previous,h.scheduledAt,h.beforePreviousStart]),
    [[at(10),at(8),true],[at(8),at(10),false]]);
  assert.equal(r.status,'review_required');
  assert.deepEqual(r.frozen,first(full).frozen);
});

test('a missing opponent at the time of a revision cannot be filled in from a later receipt',()=>{
  for (const incomplete of [single,{...a,pair:null,teamCount:0,paired:false}]) {
    const r=review(page(6,{...incomplete,scheduledAt:at(12)}),page(7,{...a,scheduledAt:at(12)}));
    assert.equal(r.reviews[0].classification,'opponents_unverified');
    assert.equal(r.reviews[0].history[0].identity,'incomplete');
  }
});

test('identity conflicts take precedence over a time change even if the pair returns',()=>{
  for (const [change,reason] of [[{...a,pair:'101/105'},'opponent_changed'],
    [{...single,singleTeamId:'105'},'opponent_changed'],[{...a,round:2},'round_changed'],
    [{...a,bestOf:5},'format_changed']]) {
    const r=review(page(6,{...change,scheduledAt:at(11)}),page(7,a));
    assert.equal(r.reviews[0].classification,'identity_conflict');
    assert.deepEqual(r.reviews[0].conflicts,[reason]);
    assert.deepEqual(r.reviews[0].history.map(h=>h.identity),['conflict','same_pair']);
  }
  const moved=page(6,{...a,scheduledAt:at(12)});
  const otherId=page(7,{...a,matchId:'13',scheduledAt:at(12)});
  const r=review(moved,otherId);
  assert.deepEqual(r.reviews.map(m=>[m.matchId,m.classification,m.conflicts]),[
    ['11','identity_conflict',['pair_reassigned']],['13','identity_conflict',['unexpected_id']]
  ]);
  assert.deepEqual(r.frozen,first(full).frozen);
});

test('a time-only correction cannot rebind a published round or reintroduce an excluded meeting',()=>{
  const fixture=roundFixture();
  fixture.exclusions.pc1.pandaScoreMeetingIds=['1012'];
  let head=freezeRounds(fixture,freezeAt);
  for (const edition of [0,1]) for (let n=1;n<=5;n++) {
    const batch=publication(edition,n);
    head=bindRound(head,head.fingerprint,batch,batch.observedAt);
  }
  const slots=head.boundEditions[0].slots.filter(s=>s.round===1);
  const matches=slots.map(({position,excluded,...m},i)=>({...m,paired:true,teamCount:2,pair:(201+2*i)+'/'+(202+2*i)}));
  const initial=publication(0,1);
  const {editionId,stageId,bestOf,observedAt}=initial;
  const stamp='2027-01-09T14:50:00.000Z';
  const moved='2027-01-09T15:15:00.000Z';
  const result=reviewSwissRevisions({editionId,stageId,bestOf,rounds:[{round:1}],expectedMeetings:4},[
    {fetchedAt:observedAt,recordedAt:observedAt,pageRows:4,matches},
    {fetchedAt:stamp,recordedAt:stamp,pageRows:1,matches:[{...matches[2],scheduledAt:moved}]}
  ]);
  const [change]=result.rounds[0].reviews;
  assert.equal(change.classification,'time_only');
  assert.equal(change.matchId,'1012');
  assert.equal(change.originalScheduledAt,slots[2].scheduledAt);
  initial.meetings[2].scheduledAt=initial.slots[2].scheduledAt=change.history[0].scheduledAt;
  assert.throws(()=>bindRound(head,head.fingerprint,initial,head.recordedAt),/round_already_bound/);
  const screened=screenRoundMembership(head,head.fingerprint,syntheticBindings(head.boundEditions),roundFixture().exclusions);
  assert.equal(screened.scheduledSeries,30);
  assert.equal(screened.candidateSeries,29);
  assert.equal(screened.rows[2].status,'excluded_whole_series');
});

test('archived revision history preserves every round digest and reproduces all eight clock changes',()=>{
  const archive=name=>JSON.parse(readFileSync(new URL('../../docs/evidence/h2-swiss-'+name+'-20261219.json',import.meta.url)));
  const revised=archive('schedule-revisions'),original=archive('round-replay'),continuity=archive('continuity');
  const selection=report=>report.rounds.map(({round,cutoffAt,frozen,status})=>({round,cutoffAt,frozen,status}));
  assert.deepEqual(selection(revised),selection(original));
  assert.deepEqual(revised.archive,original.archive);
  assert.equal(revised.frozenMeetings,60);
  assert.equal(revised.organizerConfirmation,'missing');
  assert.deepEqual(revised.counts,{timeOnly:7,opponentsUnverified:0,identityConflicts:0,
    timeRevisions:8,atOrAfterRoundCutoff:8,atOrAfterOriginalStart:3});
  const reviews=revised.rounds.flatMap(r=>r.reviews);
  assert.equal(reviews.length,7);
  for (const m of reviews) {
    const {starts}=continuity.meetings.find(row=>row.matchId===m.matchId);
    assert.equal(m.classification,'time_only');
    assert.equal(m.originalScheduledAt,starts[0].scheduledAt);
    assert.deepEqual(m.history.map(h=>[h.fetchedAt,h.previous,h.scheduledAt,h.beforeOriginalStart]),
      starts.slice(1).map((s,i)=>[s.observedAt,starts[i].scheduledAt,s.scheduledAt,s.recordedBeforeOriginalStart]));
  }
});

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
