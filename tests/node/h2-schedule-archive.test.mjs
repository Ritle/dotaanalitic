import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {auditArchive,projectCache,readCacheCopy,readEditionPages,reviewSwiss,summarizePage,projectSwissPage,swissContinuity,mergeSwissFeed}
  from '../../tools/research/audit-h2-schedule-archive.mjs';

const fetchedAt='2026-12-01T10:00:00.000Z';
const scheduledAt='2026-12-01T11:00:00.000Z';
const source={provider:'pandascore',endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20',
  fetchedAt,knownAt:null};
function synthetic() {
  const match={status:'not_started',providerMatchId:'9223372036854775807',eventSeries:{providerEventSeriesId:'11243'},
    tournament:{providerTournamentId:'22545'},name:'Round 2: private text',opponents:[],scheduledAt,seriesBestOf:3};
  return {source:{...source},data:[match,{...match,providerMatchId:'2'},...Array(18).fill({})]};
}

test('two fixed upcoming exports count parallel starts only within the same stage and format',()=>{
  const [blast,finals]=readEditionPages();
  assert.deepEqual(summarizePage(blast),{meetings:34,simultaneousGroups:6,simultaneousMeetings:12,minimumExplicitLinks:6});
  assert.deepEqual(summarizePage(finals),{meetings:14,simultaneousGroups:0,simultaneousMeetings:0,minimumExplicitLinks:0});
  assert.equal(finals.matches.filter(r=>r.bestOf===5).length,1);
  assert.equal(blast.recordedAt,null);
});

test('round label is a hint only, no identity, title, source clock or outcome is exported',()=>{
  const input=synthetic();
  input.data[1].name='Unknown Round 3: private text';
  Object.defineProperty(input.data[0],'winner',{get(){throw Error('forbidden');}});
  const view=projectCache(input,fetchedAt);
  assert.deepEqual(view.matches.map(r=>r.round),[2,null]);
  assert.equal(view.matches[0].matchId,'9223372036854775807');
  assert.doesNotMatch(JSON.stringify(view),/private|winner|opponents/);
  const report=auditArchive({views:[view],inspected:1,receiptSetSha256:'synthetic'});
  assert.equal(report.registrationAllowed,false);
  assert.equal(report.firstPublicationVerified,false);
  assert.equal(report.organizerSlotLinksVerified,false);
});

test('rejects duplicate IDs, wrong feed, status and observations at or beyond cutoff',()=>{
  const input=synthetic();
  assert.throws(()=>projectCache(input,scheduledAt),/not_strictly_future/);
  assert.throws(()=>projectCache(input,'2026-12-01T09:00:00.000Z'),/receipt_before_fetch/);
  input.source.endpoint='/dota2/matches';
  assert.throws(()=>projectCache(input,fetchedAt),/wrong_feed/);
  input.source.endpoint=source.endpoint;
  input.data[1].status='running';
  assert.throws(()=>projectCache(input,fetchedAt),/wrong_status/);
  input.data[1]=input.data[0];
  assert.throws(()=>projectCache(input,fetchedAt),/duplicate_meeting/);
});

test('repeated pages count one set and distinguish observation of a pair from publication',()=>{
  const input=synthetic();
  const early=projectCache(input,fetchedAt);
  input.source.fetchedAt='2026-12-01T10:15:00.000Z';
  for(const r of input.data.slice(0,2)) r.opponents=[{providerTeamId:'8'},{providerTeamId:'9'}];
  input.data.reverse();
  const late=projectCache(input,input.source.fetchedAt);
  const result=reviewSwiss([late,early]);
  assert.equal(result.meetings,2);
  assert.equal(result.completeStageVerified,false);
  assert.deepEqual(result.rounds[0].previousFetch,{at:fetchedAt,paired:0});
  assert.deepEqual(result.rounds[0].firstAllObserved,{at:input.source.fetchedAt,paired:2});
  assert.equal(reviewSwiss([early]).rounds[0].firstAllObserved,null);
  late.matches[0].scheduledAt='2026-12-01T11:05:00.000Z';
  assert.throws(()=>reviewSwiss([early,late]),/swiss_schedule_changed/);
});

test('same ID at an earlier time remains visible as a revision and never adds another meeting',()=>{
  const [blast]=readEditionPages();
  const original=blast.matches[0];
  const changed={...original,scheduledAt:new Date(Date.parse(original.scheduledAt)-900000).toISOString()};
  const report=auditArchive({views:[projectCache(synthetic(),fetchedAt),
    {fetchedAt:'2026-11-20T01:00:00.000Z',matches:[changed]}],inspected:2,receiptSetSha256:'synthetic'});
  assert.equal(report.blast.meetings,34);
  assert.equal(report.blast.changedTimes[0].original,original.scheduledAt);
  assert.equal(report.blast.changedTimes[0].observed,changed.scheduledAt);
});

test('COPY projection checks receipt hashes and requires a complete schedule stream',()=>{
  const json=JSON.stringify(synthetic());
  const digest=createHash('sha256').update(json).digest('hex');
  const copy=['COPY public.upcoming_source_observations (id, cache_key, recorded_at, snapshot_sha256, snapshot_text) FROM stdin;',
    ['1','schedule','2026-12-01 10:00:00.000001+00',digest,json].join('\t'),'\\.'].join('\n');
  assert.equal(readCacheCopy(copy).inspected,1);
  assert.throws(()=>readCacheCopy(copy.replace('Round 2','Round 3')),/snapshot_digest/);
  assert.throws(()=>readCacheCopy(copy.slice(0,-3)),/partial_copy/);
  assert.throws(()=>readCacheCopy(copy.replace('upcoming_source_observations','other')),/unexpected_table/);
});

const at=(hour,minute=0)=>new Date(Date.UTC(2026,11,3,hour,minute)).toISOString();
function swissPage(time,rows,recordedAt=time) {
  const data=rows.map(([matchId,ids=[],start=at(12)])=>({
    ...synthetic().data[0],providerMatchId:matchId,scheduledAt:start,
    opponents:ids.map(providerTeamId=>({providerTeamId})),
  }));
  return projectSwissPage({source:{...source,fetchedAt:time},data},recordedAt);
}
const timeline=(...views)=>swissContinuity({views,inspected:views.length,receiptSetSha256:'synthetic'});

test('same Swiss ID before and after the pairing, unsorted receipts and reversed teams',()=>{
  const early=swissPage(at(9),[['12',['30001']]]);
  const paired=swissPage(at(10),[['12',['30001','30002']]],at(10,1));
  const later=swissPage(at(11),[['12',['30002','30001']]]);
  const a=timeline(later,early,paired);
  assert.deepEqual(a,timeline(early,paired,later));
  assert.equal(a.unchangedTimeThroughPair,1);
  assert.equal(a.meetings[0].oneTeam,1);
  assert.equal(a.meetings[0].distinctPairs,1);
  assert.equal(a.meetings[0].priorUnpairedAt,at(9));
  assert.equal(a.meetings[0].firstPairedAt,at(10));
  assert.equal(a.rounds[0].firstRecordedTogether,at(10,1));
  assert.doesNotMatch(JSON.stringify(a),/30001|30002|private text/);
  assert.equal(a.registrationAllowed,false);
  assert.equal(a.identityIndependentlyVerified,false);
});

test('a missing page row, a polling gap and an archive ending before the pair are distinct',()=>{
  const first=swissPage(at(9),[['1'],['2'],['3',[],at(15)]]);
  const middle=swissPage(at(10),[['3',[],at(15)]]);
  const last=swissPage(at(11),[['1',['7','8']],['3',[],at(15)]]);
  const result=timeline(first,middle,last);
  assert.deepEqual(result.counts,{transition_with_page_gap:1,absent_before_start:1,unpaired_at_archive_end:1});
  assert.equal(result.unchangedTimeThroughPair,0);
  assert.equal(result.meetings[0].missingBeforePair,1);
  assert.equal(result.meetings[1].stableTimeThroughPair,null);
  assert.equal(timeline(first,swissPage(at(12),[])).counts.capture_gap_across_start,2);
  assert.equal(timeline(first,swissPage(at(10),[]),last).meetings[0].missingBetween,1);
});

test('a new ID at the same time does not establish a transition, repeated pairs surface separately',()=>{
  const early=swissPage(at(9),[['1'],['2',['9','8']]]);
  const later=swissPage(at(10),[['3',['4','5']],['6',['8','9']]]);
  const result=timeline(early,later);
  assert.equal(result.distinctMeetings,4);
  assert.equal(result.unchangedTimeThroughPair,0);
  assert.equal(result.counts.already_paired,3);
  assert.deepEqual(result.meetings[0].otherIdsForSameRoundPair,[]);
  assert.deepEqual(result.meetings[1].otherIdsForSameRoundPair,['6']);
  assert.deepEqual(result.meetings[3].otherIdsForSameRoundPair,['2']);
});

test('time and opponent corrections remain visible even after reverting to earlier values',()=>{
  const a=swissPage(at(8),[['1'],['2']]);
  const b=swissPage(at(9),[['1',[],at(13)],['2',['7','8']]]);
  const c=swissPage(at(10),[['1',['5','6']],['2',[],at(14)]]);
  const d=swissPage(at(12,1),[['2',['7','9'],at(13)]]);
  const r=timeline(a,b,c,d);
  assert.deepEqual(r.changedTimeIds,['1','2']);
  assert.equal(r.meetings[0].stableTimeThroughPair,false);
  assert.equal(r.meetings[1].stableTimeThroughPair,true);
  assert.equal(r.meetings[1].pairDisappeared,true);
  assert.equal(r.meetings[1].distinctPairs,2);
  assert.equal(r.meetings[1].starts.at(-1).recordedBeforeOriginalStart,false);
  assert.equal(r.rounds[0].firstRecordedTogether,null);
});

test('a later meeting can still be in the future when its round deadline has passed',()=>{
  const first=swissPage(at(9),[['1',['1','2']],['2',[],at(15)]]);
  const late=swissPage(at(11,59),[['2',['3','4'],at(15)]],at(12));
  const result=timeline(first,late);
  assert.equal(result.rounds[0].seenWithPair,2);
  assert.equal(result.rounds[0].recordedBeforeEarliestListedStart,1);
  assert.equal(result.rounds[0].firstRecordedTogether,null);
  assert.throws(()=>swissPage(at(11),[['1']],at(12)),/not_strictly_future/);
  assert.throws(()=>timeline(first,first),/duplicate_capture_clock/);
  assert.throws(()=>swissPage(at(9),[['1'],['1']]),/duplicate_meeting/);
  assert.throws(()=>projectSwissPage({source:{...source,fetchedAt:at(9),endpoint:source.endpoint.replace('page=1','page=2')},data:[]},at(9)),/unexpected_swiss_page/);
});

test('one pair moving during publication is distinct from a later omission on the first page',()=>{
  const first=swissPage(at(7),[['1',['7','8']],['2']]);
  const full=swissPage(at(8),[['1',['5','6']],['2',['8','7']]]);
  const missing=swissPage(at(9),[['2',['7','8']]]);
  const revised=swissPage(at(10),[['1',['3','4']],['2',['7','8']]]);
  const round=timeline(first,full,missing,revised).rounds[0];
  assert.deepEqual(round.moves,[{from:'1',to:'2',observedAt:at(8)}]);
  assert.equal(round.firstRecordedTogether,at(8));
  assert.equal(round.subsequentPages,2);
  assert.equal(round.incompletePages,1);
  assert.equal(round.changedObservedPages,1);
});

test('matching server and operator captures count once, conflicts stop and overdue rows are excluded',()=>{
  const t='2026-12-04T10:00:00.000Z';
  const snapshot={source:{...source,fetchedAt:t},data:[{...synthetic().data[0],scheduledAt:'2026-12-04T12:00:00.000Z'}]};
  const local={views:[projectSwissPage(snapshot,'2026-12-04T10:01:00.000Z')],inspected:1,receiptSetSha256:'synthetic'};
  const receipt={snapshot,recordedAt:t,id:'1',sha:'a'.repeat(64)};
  const late='2026-12-04T12:00:00.000Z';
  const second={...receipt,id:'2',recordedAt:late,snapshot:{...snapshot,source:{...source,fetchedAt:late}}};
  const result=mergeSwissFeed(local,[receipt,second]);
  assert.equal(result.overlap,1);
  assert.equal(result.pages,2);
  assert.equal(result.lateServerRowsRemoved,1);
  assert.equal(result.counts.capture_gap_across_start,1);
  assert.throws(()=>mergeSwissFeed(local,[receipt,receipt]),/invalid_server_capture/);
  assert.throws(()=>mergeSwissFeed(local,[{...receipt,recordedAt:'2026-12-04T10:05:00.000Z'}]),/stale_server_capture/);
  snapshot.data[0].opponents=[{providerTeamId:'8'},{providerTeamId:'9'}];
  assert.throws(()=>mergeSwissFeed(local,[receipt]),/conflicting_capture/);
});

test('published Swiss summary accounts for every observed ID and preserves the original deadline',()=>{
  const bytes=readFileSync(new URL('../../docs/evidence/h2-swiss-continuity-20261219.json',import.meta.url));
  const report=JSON.parse(bytes);
  assert.equal(report.pages,2112);
  assert.equal(report.pages,report.localPages+report.serverPages-report.overlap);
  assert.equal(new Set(report.meetings.map(m=>m.matchId)).size,60);
  assert.deepEqual(report.localOnlyCounts,{transition_observed:28,capture_gap_across_start:8,unpaired_at_archive_end:18});
  assert.equal(report.unchangedTimeThroughPair,60);
  assert.deepEqual(report.rounds.map(r=>r.recordedBeforeEarliestListedStart),[12,12,12,12,12]);
  assert.deepEqual(report.rounds.map(r=>r.moves.length),[0,0,0,5,0]);
  assert(report.rounds.every(r=>r.firstRecordedTogether && r.changedObservedPages===0 &&
    r.moves.every(move=>move.observedAt<r.firstRecordedTogether)));
  assert.equal(report.changedTimeIds.length,7);
  assert.equal(report.meetings.find(m=>m.matchId==='1847899').starts.at(-1).recordedBeforeOriginalStart,false);
  assert.equal(report.registrationAllowed,false);
});
