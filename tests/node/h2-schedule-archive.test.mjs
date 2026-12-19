import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {auditArchive,projectCache,readCacheCopy,readEditionPages,reviewSwiss,summarizePage}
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
