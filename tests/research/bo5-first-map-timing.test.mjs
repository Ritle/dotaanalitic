import assert from 'node:assert/strict';
import {test} from 'node:test';
import {auditTiming,report} from '../../tools/research/bo5-first-map-timing.mjs';
import {verifiedMapClock} from '../../tools/research/bo5-first-map-catalogue.mjs';

test('only the verified complete series supplies map one even when provider rows are shuffled',()=>{
  const meeting={valveList:true,playedBeforeCutoff:true,openDotaSeriesId:'2',leagueId:'1',mapIds:['7','8','9']};
  const maps=[9,7,8].map(id=>({match_id:id,leagueid:1,series_type:2,series_id:2,start_time:id*1000}));
  assert.equal(verifiedMapClock(meeting,maps).firstMap,'7');
  assert.throws(()=>verifiedMapClock(meeting,maps.filter(m=>m.match_id!==7)));
  assert.throws(()=>verifiedMapClock(meeting,maps.map(m=>({...m,start_time:7000}))));
  assert.equal(verifiedMapClock({...meeting,valveList:false},maps).firstMapAt,null);
});

const clock={matchId:'12',stage:'4',teams:['9','8'],firstMap:'22',firstMapAt:'2026-11-29T12:55:00Z'};
const pair={matchId:'12',stage:'4',teams:['8','9'],fetched:'2026-11-29T12:54:59Z',
  recorded:'2026-11-29T12:54:59.999999Z',scheduled:'2026-11-29T13:00:00Z'};
test('an early actual start overrides the schedule, with a strict microsecond boundary',()=>{
  assert.equal(auditTiming(pair,clock).status,'before_first_map');
  for(const recorded of [clock.firstMapAt,'2026-11-29T12:55:00.000001Z'])
    assert.equal(auditTiming({...pair,recorded},clock).status,'late');
});
test('a cutoff cannot replace a missing pair, and a schedule cannot replace missing map evidence',()=>{
  assert.equal(auditTiming(null,clock).status,'no_observation');
  assert.equal(auditTiming(pair,null).status,'clock_unverified');
  assert.equal(auditTiming(pair,{...clock,firstMap:null,firstMapAt:null}).status,'clock_unverified');
  assert.equal(auditTiming(pair,{...clock,teams:[]}).status,'identity_unverified');
});

test('a missing schema cannot produce zero counts or a claim about archived observations',()=>{
  const data={format:'bo5-bound-map-clocks-v1',rows:[clock],archiveReceipt:{matchId:'12',providerFirstMapAt:clock.firstMapAt,
    bracketFetched:'2026-11-30T11:00:00Z'}};
  const result=report(data,{availability:'migration_086_missing',rows:[]});
  assert.equal(result.counts.recordedPairs,null);
  assert.equal(result.counts.beforeFirstMap,null);
  assert.equal(result.rows[0].status,'database_unavailable');
  assert.equal(result.archiveReceipt.fetchedBeforeMap,false);
});
test('conflicting identities and reversed observation clocks fail closed',()=>{
  for(const bad of [{matchId:'13'},{stage:'5'},{teams:['9','7']},{teams:['9','9']}])
    assert.equal(auditTiming(pair,{...clock,...bad}).status,'identity_conflict');
  assert.throws(()=>auditTiming({...pair,recorded:'2026-11-29T12:54:58Z'},clock));
});
