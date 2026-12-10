import assert from 'node:assert/strict';
import test from 'node:test';
import {archiveByAccount,summarizeEarlier,summarizeTarget} from
  '../../tools/research/dl30-swiss-h2-history-screen.mjs';

const cutoff = Date.parse('2026-12-02T09:00:00Z') / 1000;
const us = n => (BigInt(n) * 1000000n).toString();
const at = BigInt(us(cutoff));
const old = (id, start, end, extra={}) => ({map_id:id,series_id:'2',hero_id:1,
  started_us:us(start),completed_us:us(end),first_known_receipt_us:null,...extra});

test('history excludes target, sibling series, ongoing, equal-cutoff and broken clocks', () => {
  const warmup = cutoff - 90 * 86400;
  const rows = [
    old('1',warmup-1,warmup+19),
    old('2',warmup,warmup+20,{first_known_receipt_us:us(cutoff-1)}),
    old('2',warmup,warmup+20,{first_known_receipt_us:us(cutoff-1)}),
    old('3',cutoff-20,cutoff-1,{hero_id:2,first_known_receipt_us:us(cutoff)}),
    old('4',cutoff-20,cutoff),
    old('5',cutoff-20,cutoff+1),
    old('6',cutoff+1,cutoff+20),
    old('7',cutoff-20,cutoff-10,{series_id:'9'}),
    old('8',cutoff-20,cutoff-10),
    old('10',cutoff-10,cutoff-20),
  ];
  assert.deepEqual(summarizeEarlier(rows,{mapId:'8',seriesId:'9',cutoffUs:at,heroId:1}),
    {prior:3,recent:2,sameHero:1,observedBefore:1});
});

test('archive overlay requires pinned evidence, same numeric account, eligible clock and non-target prior', () => {
  const archived = {mapId:'30',leagueId:'2',tier:'professional',confirmed:true,targetPairs:1,
    playerSlotsCompared:10,sourceStartAt:new Date((cutoff-6000)*1000).toISOString(),
    sourceCompletedAt:new Date((cutoff-4000)*1000).toISOString()};
  const proof = {verified:true, inputSha256:'input',targetOutcomesQueried:false,scoringPerformed:false,
    archivedMapChecks:[archived]};
  const row = {earlier_map_id:'30',target_map:'31',account_id:'100',earlier_league_id:'2',
    earlier_start:cutoff-6000,earlier_completed:cutoff-4000};
  const input = {localOnly:true,rows:[row]};
  const bound = archiveByAccount(proof,input,'input',new Set(['31']));
  assert.deepEqual(bound.get('100'),[{mapId:'30',start:cutoff-6000,complete:cutoff-4000}]);
  assert.throws(() => archiveByAccount(proof,input,'other',new Set(['31'])),/pointer_mismatch/);
  assert.throws(() => archiveByAccount(proof,input,'input',new Set(['30','31'])),/unconfirmed_earlier_archive_map/);
  assert.throws(() => archiveByAccount(proof,{localOnly:true,rows:[{...row,earlier_completed:cutoff}]},
    'input',new Set(['31'])),/archive_clock_or_account_mismatch/);
});

function fixture() {
  const sr = [0,1,2,3,4,128,129,130,131,132].map((player_slot,i) => ({
    player_slot,hero_id:i+1,account_id:String(i+100),series_id:'9',radiant_team:'21',dire_team:'22',start_time:cutoff,
  }));
  const target = {mapId:'31',seriesId:'9'};
  const resolutions = new Map(sr.map((r,i) => [r.account_id,{playerId:String(i+1),status:'verified'}]));
  const history = new Map(sr.map((r,i) => [String(i+1)+':'+r.account_id,i === 0 ? [] :
    Array.from({length:5},(_,k) => old(String(50+k),cutoff-120-k,cutoff-20-k))]));
  const archived = new Map([['100',[{mapId:'30',start:cutoff-6000,complete:cutoff-4000}]]]);
  return {target,pinned:sr,observed:sr,resolutions,history,archived,targetReceipt:false,eloFloor:5};
}

test('archive confirms only recent participation and cannot create local or target receipt evidence', () => {
  const x = fixture(), r = summarizeTarget(x);
  assert.equal(r.tenVerifiedDistinctPlayers,true);
  assert.equal(r.allTenSomeLocal90DayHistory,false);
  assert.equal(r.allTenSomeLocalOrArchived90DayHistory,true);
  assert.equal(r.allTenAtLeastFiveEarlierMaps,false);
  assert.equal(r.targetReceipt,false);
  assert.equal(r.players[0].history.recent,0);
  assert.equal(r.players[0].hasArchivedRecentEvidence,true);
  assert(!('account' in r.players[0]) && !('playerId' in r.players[0]));
  x.archived.get('100')[0].complete = cutoff;
  assert.equal(summarizeTarget(x).allTenSomeLocalOrArchived90DayHistory,false);
});

test('different verified accounts resolving to one player do not count as ten distinct players', () => {
  const x = fixture();
  x.resolutions.set('101',{playerId:'1',status:'verified'});
  const r = summarizeTarget(x);
  assert.equal(r.tenDistinctAccounts,true);
  assert.equal(r.tenVerifiedDistinctPlayers,false);
  assert.equal(r.allTenSomeLocalOrArchived90DayHistory,false);
});

test('changed sides or shifted start relative to frozen slot input stop accounting for the map', () => {
  const x = fixture();
  const swapped = x.observed.map(r=>({...r,radiant_team:r.dire_team,dire_team:r.radiant_team}));
  const shifted = x.observed.map(r=>({...r,start_time:r.start_time+1}));
  for (const observed of [swapped,shifted]) {
    const r = summarizeTarget({...x,observed});
    assert.equal(r.slotDataVerified,false);
    assert.equal(r.tenVerifiedDistinctPlayers,false);
  }
});
