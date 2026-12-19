import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,mkdtempSync,writeFileSync,rmSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registrationDigest} from '../../tools/research/conditional-registration.mjs';
import {compareSwissOrganizerRevisions,reviewSwissRevisions} from '../../tools/research/replay-h2-swiss-rounds.mjs';
import {readSwissOrganizerReview} from '../../tools/research/compare-h2-swiss-revisions.mjs';
import {bindRound,freezeRounds,screenRoundMembership} from '../../tools/research/rehearse-h2-rounds.mjs';
import {freezeAt,publication,roundFixture} from '../fixtures/h2-rounds.mjs';
import {syntheticBindings} from '../fixtures/h2-joint-exclusions.mjs';

const plan={editionId:'1',stageId:'2',expectedMeetings:2,bestOf:3,rounds:[{round:1},{round:2}]};
const at=n=>new Date(Date.UTC(2026,11,2,n)).toISOString();
const a={matchId:'11',editionId:'1',stageId:'2',round:1,bestOf:3,scheduledAt:at(10),
  paired:true,teamCount:2,pair:'101/102'};
const b={...a,matchId:'12',pair:'103/104'};
const page=(n,...matches)=>({fetchedAt:at(n),recordedAt:at(n),pageRows:20,matches});
const full=page(5,a,b);
const moved=page(7,{...a,scheduledAt:at(15)});
const again=page(11,{...a,scheduledAt:at(14)});
const pages=[full,moved,page(13)];
const fixture={meetingId:'11',teamIds:['102','101'],bestOf:3,scheduledAt:at(15)};
const doc=(n,fixtures=[fixture])=>({round:1,url:'https://organizer.invalid/swiss',publishedAt:at(n),
  observedAt:at(n),recordedAt:at(n),fixtures});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function bundle(docs,overrides={}) {
  const sources=new Map();
  const documents=docs.map(d=>{
    const source=Buffer.from('Synthetic schedule '+JSON.stringify([d.round,d.fixtures]));
    const sourceSha256=sha(source);
    sources.set(sourceSha256,source);
    return {...d,sourceSha256};
  });
  const bytes=Buffer.from(JSON.stringify({format:'h2-swiss-organizer-reviews-v1',source:'organizer',
    editionId:'1',stageId:'2',syntheticOnly:true,documents,...overrides}));
  return {bytes,expectedSha256:sha(bytes),readSource:key=>sources.get(key)};
}
const compare=(docs,views=pages)=>compareSwissOrganizerRevisions(plan,views,bundle(docs));
const review=(docs,views)=>compare(docs,views).rounds[0].comparisons[0];

test('verified explicit reference and unordered pair match only the changed meeting, without rebinding',()=>{
  const report=compare([doc(8)]);
  const original=reviewSwissRevisions(plan,pages);
  assert.equal(report.syntheticOnly,true);
  assert.equal(report.providerReportSha256,registrationDigest(original));
  assert.deepEqual(report.counts,{matched:1,unconfirmed:0,conflict:0});
  assert.equal(report.rounds[0].comparisons[0].reason,'explicit_link_and_pair_match');
  assert.equal(report.rounds[0].status,'review_required');
  assert.deepEqual(report.rounds[0].frozen,original.rounds[0].frozen);
  assert.equal(report.rounds[0].cutoffAt,at(10));
  assert.equal(report.rounds[0].comparisons[0].originalScheduledAt,at(10));
  assert.equal(report.rounds[1].status,'not_observed');
  assert.equal(report.frozenMeetings,2);
  assert.equal(JSON.stringify(report).includes('101/102'),false);
  for (const key of ['selectionChanged','registrationPerformed','collectionAllowed','scoringAllowed','activationAllowed'])
    assert.equal(report[key],false);
});

test('each simultaneous meeting needs its own explicit link and two participants',()=>{
  const other={meetingId:'12',teamIds:['104','103'],bestOf:3,scheduledAt:at(15)};
  const views=[full,page(7,{...a,scheduledAt:at(15)},{...b,scheduledAt:at(15)}),page(13)];
  const check=fixtures=>compare([doc(8,fixtures)],views).rounds[0].comparisons.map(c=>c.reason);
  const match='explicit_link_and_pair_match';
  assert.deepEqual(check([other,fixture]),[match,match]);
  assert.deepEqual(check([other]),['meeting_missing',match]);
  assert.deepEqual(check([other,{...fixture,meetingId:null}]),['explicit_link_missing',match]);
  assert.deepEqual(check([other,{...fixture,teamIds:['101']}]),['organizer_pair_incomplete',match]);
  const swapped=[{...fixture,meetingId:'12'},{...other,meetingId:'11'}];
  assert.deepEqual(check(swapped),['opponent_changed','opponent_changed']);
  assert.deepEqual(check(swapped.toReversed()),check(swapped));
});

test('second change supersedes the first, no stale or late confirmation even on reversal',()=>{
  const views=[full,moved,again,page(13)];
  const current=doc(12,[{...fixture,scheduledAt:at(14)}]);
  assert.equal(review([doc(8)],views).reason,'stale_revision');
  assert.equal(review([doc(12)],views).reason,'stale_time');
  assert.equal(review([current,doc(8)],views).status,'matched');
  assert.equal(review([current],views).revisionCount,2);
  assert.equal(review([{...current,publishedAt:at(6)}],views).reason,'stale_revision');
  assert.equal(review([{...current,recordedAt:at(14)}],[...views,page(14)]).reason,'late_receipt');
  assert.equal(review([doc(8),doc(12,[])],views).reason,'meeting_missing');
  const back=[full,moved,page(9,{...a,scheduledAt:at(10)}),page(11,{...a,scheduledAt:at(15)}),page(13)];
  assert.equal(review([doc(8)],back).reason,'stale_revision');
  assert.equal(review([doc(12)],back).status,'matched');
});

test('a later download of identical undated bytes cannot revive a superseded revision',()=>{
  const views=[full,moved,page(9,{...a,scheduledAt:at(10)}),page(11,{...a,scheduledAt:at(15)}),page(13)];
  const old={...doc(8),publishedAt:null};
  const duplicate={...doc(12),publishedAt:null};
  assert.equal(review([old,duplicate],views).reason,'stale_revision');
  const fresh={...doc(12,[fixture,{...fixture,meetingId:'12',teamIds:['103','104']}]),publishedAt:null};
  assert.equal(review([old,fresh],views).status,'matched');
});

test('identity discrepancies remain visible after a later correction and outrank time mismatch',()=>{
  for (const [parts,reason] of [[{meetingId:'91'},'meeting_id_changed'],
    [{teamIds:['105']},'opponent_changed'],[{bestOf:5},'round_or_format_changed']]) {
    const row=review([doc(8,[{...fixture,...parts,scheduledAt:at(12)}]),doc(9)]);
    assert.equal(row.status,'conflict');
    assert.equal(row.reason,reason);
  }
  assert.equal(review([{...doc(8),round:2}]).reason,'round_or_format_changed');
  assert.equal(review([doc(8,[{...fixture,scheduledAt:at(16)}])]).reason,'time_disagrees');
  const changed=page(7,{...a,pair:'101/105',scheduledAt:at(15)});
  assert.equal(review([doc(8)],[full,changed,page(13)]).reason,'provider_identity_conflict');
  const partial=page(7,{...a,scheduledAt:at(15),paired:false,pair:null,teamCount:1,singleTeamId:'102'});
  assert.equal(review([doc(8)],[full,partial,page(13)]).reason,'provider_pair_incomplete');
});

test('reject mixed scope, duplicate references, forged clocks, outcomes and untrusted hosts',()=>{
  for (const overrides of [{source:'pandascore'},{editionId:'5'},{stageId:'4'},{syntheticOnly:false}])
    assert.throws(()=>compareSwissOrganizerRevisions(plan,pages,bundle([doc(8)],overrides)));
  for (const docs of [[doc(14)],[{...doc(8),publishedAt:at(9)}],[{...doc(8),recordedAt:at(7)}],
    [doc(8),doc(8)],[{...doc(8),round:3}],[{...doc(8),url:'https://organizer.invalid.example.org'}],
    [doc(8,[{...fixture,winner:'101'}])],[doc(8,[fixture,{...fixture,meetingId:'12'}])],
    [doc(8,[fixture,{...fixture,teamIds:['103','104']}])]])
    assert.throws(()=>compare(docs));
});

test('review file and underlying source are checked independently before accepting a match',t=>{
  const directory=mkdtempSync(join(tmpdir(),'h2-swiss-review-'));
  const archive=bundle([doc(8)]);
  const hash=JSON.parse(archive.bytes).documents[0].sourceSha256;
  const source=join(directory,hash+'.source');
  t.after(()=>{
    rmSync(source,{force:true});
    rmSync(join(directory,'review.json'),{force:true});
    rmdirSync(directory);
  });
  writeFileSync(join(directory,'review.json'),archive.bytes);
  writeFileSync(source,archive.readSource(hash));
  const run=pin=>compareSwissOrganizerRevisions(plan,pages,readSwissOrganizerReview(directory,pin));
  assert.equal(run(archive.expectedSha256).counts.matched,1);
  assert.throws(()=>run('0'.repeat(64)),/organizer_review_changed/);
  writeFileSync(source,'edited');
  assert.throws(()=>run(archive.expectedSha256),/organizer_source_changed/);
});

test('a corroborated delay remains diagnostic for an already excluded series',()=>{
  const fixturePlan=roundFixture();
  fixturePlan.exclusions.pc1.pandaScoreMeetingIds=['1012'];
  let head=freezeRounds(fixturePlan,freezeAt);
  for (const edition of [0,1]) for (let n=1;n<=5;n++) {
    const batch=publication(edition,n);
    head=bindRound(head,head.fingerprint,batch,batch.observedAt);
  }
  const bindings=syntheticBindings(head.boundEditions);
  const screen=()=>screenRoundMembership(head,head.fingerprint,bindings,roundFixture().exclusions);
  const before=screen();
  const batch=publication(0,1);
  const {editionId,stageId,bestOf,observedAt}=batch;
  const matches=batch.meetings.map((m,i)=>({...m,round:1,paired:true,teamCount:2,pair:(201+2*i)+'/'+(202+2*i)}));
  const stamp='2027-01-09T14:50:00.000Z',checked='2027-01-09T14:52:00.000Z',newTime='2027-01-09T15:15:00.000Z';
  const pages=[{fetchedAt:observedAt,recordedAt:observedAt,pageRows:4,matches},
    {fetchedAt:stamp,recordedAt:stamp,pageRows:1,matches:[{...matches[2],scheduledAt:newTime}]},
    {fetchedAt:checked,recordedAt:checked,pageRows:0,matches:[]}];
  const official={...doc(1),publishedAt:stamp,observedAt:checked,recordedAt:checked,
    fixtures:[{meetingId:'1012',teamIds:['205','206'],bestOf:3,scheduledAt:newTime}]};
  const scope={editionId,stageId,bestOf,rounds:[{round:1}],expectedMeetings:4};
  const r=compareSwissOrganizerRevisions(scope,pages,bundle([official],{editionId,stageId}));
  const [change]=r.rounds[0].comparisons;
  assert.equal(change.status,'matched');
  assert.equal(change.matchId,'1012');
  assert.equal(r.rounds[0].cutoffAt,batch.meetings[0].scheduledAt);
  assert.equal(change.originalScheduledAt,batch.meetings[2].scheduledAt);
  batch.meetings[2].scheduledAt=batch.slots[2].scheduledAt=change.scheduledAt;
  assert.throws(()=>bindRound(head,head.fingerprint,batch,head.recordedAt),/round_already_bound/);
  assert.deepEqual(screen(),before);
  assert.equal(before.rows[2].status,'excluded_whole_series');
  assert.equal(before.candidateSeries,29);
});

test('the real replay has seven unresolved meetings, no synthetic references and no changed selection',()=>{
  const evidence=name=>JSON.parse(readFileSync(new URL('../../docs/evidence/h2-swiss-'+name+'.json',import.meta.url)));
  const report=evidence('organizer-revisions-20261220');
  const previous=evidence('schedule-revisions-20261219');
  const {proposalSha256,archive,...prior}=previous;
  assert.equal(report.providerReportSha256,registrationDigest(prior));
  assert.equal(report.proposalSha256,proposalSha256);
  assert.deepEqual(report.archive,archive);
  assert.equal(report.syntheticOnly,false);
  assert.equal(report.organizerDocuments,0);
  assert.equal(report.organizerReviewSha256,null);
  assert.deepEqual(report.counts,{matched:0,unconfirmed:7,conflict:0});
  assert.equal(report.frozenMeetings,60);
  for (const [i,r] of report.rounds.entries()) {
    assert.equal(r.cutoffAt,previous.rounds[i].cutoffAt);
    assert.deepEqual(r.frozen,previous.rounds[i].frozen);
    assert.deepEqual(r.comparisons.map(c=>c.matchId),previous.rounds[i].reviews.map(c=>c.matchId));
    assert(r.comparisons.every(c=>c.reason==='organizer_missing'));
  }
});
