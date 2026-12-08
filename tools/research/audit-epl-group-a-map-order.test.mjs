import assert from 'node:assert/strict';
import {test} from 'node:test';
import {auditPositions} from './audit-epl-group-a-map-order.mjs';

// Synthetic clocks and IDs for strict interval boundaries.
const iso=s=>new Date(s*1000).toISOString();
const games=[{position:1,begin:iso(5),end:iso(20)},{position:2,begin:iso(30),end:iso(40)}];
const maps=[{id:'100',start:1000,end:16000,seriesGame:0},{id:'200',start:27000,end:39000,seriesGame:1}];
const ids=maps.map(m=>m.id);
test('matches shuffled receipts by overlap, verifies order against two Valve records',()=>{
  assert.deepEqual(auditPositions(games.toReversed(),ids,maps.toReversed()).map(m=>[m.mapId,m.overlapSeconds]),[['100',11],['200',9]]);
  assert.throws(()=>auditPositions(games,ids.toReversed(),maps),/series list disagrees/);
  assert.throws(()=>auditPositions(games,ids,[maps[0],{...maps[1],seriesGame:0}]),/position disagrees/);
});
test('rejects duplicate IDs, competing or merely touching intervals, and omitted maps',()=>{
  assert.throws(()=>auditPositions(games,['100','100'],maps),/duplicate/);
  assert.throws(()=>auditPositions(games,ids,[maps[0],{...maps[1],start:19000}]),/overlap/);
  assert.throws(()=>auditPositions(games,ids,[{...maps[0],end:5000},maps[1]]),/overlap/);
  assert.throws(()=>auditPositions(games,ids,maps.slice(1)),/map count/);
});
