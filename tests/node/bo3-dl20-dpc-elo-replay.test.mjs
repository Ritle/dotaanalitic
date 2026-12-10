import assert from 'node:assert/strict';
import test from 'node:test';
import {auditReplay,guardHistory} from '../../tools/research/check-dl20-dpc-elo-replay.mjs';

const five=start=>Array.from({length:5},(_,i)=>({playerId:String(start+i)}));
const a=five(1),b=five(6);
const coverage=Object.fromEntries([...a,...b].map(p=>[p.playerId,4]));
const game=(matchId,series,start,end,seriesEnd,teamAWon)=>({
  matchId:String(matchId),seriesKey:'opendota:'+series,isPro:true,
  startedAtUs:String(start),completedAtUs:String(end),seriesCompletedAtUs:String(seriesEnd),
  teamA:a,teamB:b,teamAWon,knownAt:null
});
const maps=[
  game(1,11,10,20,30,true),
  game(2,12,15,21,35,false),
  game(3,11,20,30,30,true),
  game(4,12,24,35,35,false)
];
const series=[{seriesId:'11',maps:2},{seriesId:'12',maps:2}];
const scope={cutoffAtUs:'40',deniedMaps:new Set(['22','23']),deniedSeries:new Set(['13','15']),
  targetSeriesKey:'opendota:13'};

test('matches strict-prefix reference with overlapping maps and a start at another map completion',()=>{
  const result=auditReplay(maps,series,scope,coverage);
  assert.equal(result.checkedPreStartStates,4);
  assert.equal(result.minimumPlayerMaps,4);
  assert.equal(result.provenHistoricalAvailabilityMaps,0);
  assert.equal(result.prefixReferenceMatched,true);
  assert.deepEqual(auditReplay(maps.toReversed(),series.toReversed(),scope,coverage),result);
});

test('rejects a protected sibling, a protected alias and a duplicate map',()=>{
  assert.throws(()=>guardHistory([{...maps[0],matchId:'23'},...maps.slice(1)],series,scope),/protected/);
  assert.throws(()=>guardHistory([{...maps[0],nativeSeriesId:'15'},...maps.slice(1)],series,scope),/protected/);
  assert.throws(()=>guardHistory([...maps,maps[0]],series,scope),/duplicate/);
});

test('rejects a series finishing at cutoff, missing sibling, early series end and an invented clock',()=>{
  assert.throws(()=>guardHistory(maps,series,{...scope,cutoffAtUs:'35'}),/not complete/);
  assert.throws(()=>guardHistory(maps.slice(1),series,scope),/partial/);
  assert.throws(()=>guardHistory([{...maps[0],seriesCompletedAtUs:'26'},...maps.slice(1)],series,scope),/time bounds/);
  assert.throws(()=>guardHistory([{...maps[0],knownAt:'2023-01-01T00:00:00Z'},...maps.slice(1)],series,scope),/availability claim/);
});

test('recounts participation per identity and rejects an incorrect frozen depth',()=>{
  assert.throws(()=>auditReplay(maps,series,scope,{...coverage,1:5}),/frozen coverage/);
});
