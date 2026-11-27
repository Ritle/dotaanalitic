import assert from 'node:assert/strict';
import test from 'node:test';
import {coveredPlayers, chooseForecast, compare} from '../../tools/research/bo3-bilateral-history.mjs';

const accounts = Array.from({length:10}, (_,i)=>String(i+1));
const cutoff = '2026-05-01T00:00:00.000Z';
const end = Date.parse(cutoff)/1000;
function map(id, players, finished=end-1) {
  return {id, end:finished, accounts:[...players,...Array.from({length:10-players.length},(_,i)=>String(100+i))]};
}

test('absence or coverage of only one target side retains the baseline, whatever its value',()=>{
  for (const maps of [[],[map('1',['1']),map('2',['1'])],[map('3',['6'])]]) {
    const covered=coveredPlayers(accounts,maps,cutoff,30);
    assert.equal(chooseForecast(covered,0.25,0.79),0.25);
  }
  assert.deepEqual(coveredPlayers(accounts,[map('1',['1']),map('2',['1','2'])],cutoff,30),{a:2,b:0});
});
test('two target sides may occur in one historical lineup or on separate maps; swapping sides preserves selection',()=>{
  for (const maps of [[map('1',['1','6'])],[map('1',['1']),map('2',['6','7'])]]) {
    const covered=coveredPlayers(accounts,maps,cutoff,30);
    assert.equal(chooseForecast(covered,0.25,0.79),0.79);
    const swapped=coveredPlayers([...accounts.slice(5),...accounts.slice(0,5)],maps,cutoff,30);
    assert.deepEqual(swapped,{a:covered.b,b:covered.a});
    assert.equal(chooseForecast(swapped,0.75,0.21),0.21);
  }
});
test('boundary, duplicate, identity and unrelated-map checks fail closed',()=>{
  assert.deepEqual(coveredPlayers(accounts,[map('1',['5','10'],end-30*86400)],cutoff,30),{a:1,b:1});
  for (const maps of [[map('1',['1'],end)],[map('1',['1'],end-30*86400-1)],
      [map('1',['1']),map('1',['1'])],[map('1',['1','1'])],[map('1',[])]]) {
    assert.throws(()=>coveredPlayers(accounts,maps,cutoff,30));
  }
  assert.throws(()=>coveredPlayers([...accounts.slice(1),'2'],[],cutoff,30));
});
test('empty tournament cohort has null losses; tied forecast has no correct favourite',()=>{
  const empty=compare([]);
  assert.equal(empty.bilateral.brier,null); assert.equal(empty.deltaLogLoss,null);
  const scored=compare([{base:0.8,full:0.5,bilateral:0.5,teamAWon:true}]);
  assert.equal(scored.bilateral.ties,1); assert.equal(scored.bilateral.correct,0);
  assert.equal(scored.deltaBrier,scored.bilateral.brier-scored.base.brier);
});
