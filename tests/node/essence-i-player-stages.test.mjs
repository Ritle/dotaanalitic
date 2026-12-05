import assert from 'node:assert/strict';
import {test} from 'node:test';
import stages from '../../packages/db/src/reviewed-essence-i-stages.json' with {type:'json'};
import report from '../../docs/evidence/1win-essence-i-players.json' with {type:'json'};

test('each confirmed Essence I map appears in one stage with the verified accounts',()=>{
  const maps=stages.flatMap(stage=>stage.maps);
  const expected=report.maps.filter(row=>!row.issue);
  assert.equal(new Set(stages.map(s=>s.tournamentId)).size,4);
  assert.equal(new Set(maps.map(m=>m.matchId)).size,maps.length);
  assert.deepEqual(maps.map(m=>m.matchId).sort(),expected.map(m=>m.id).sort());
  for(const map of maps){
    assert.deepEqual(map.accounts,expected.find(row=>row.id===map.matchId).slots.map(s=>s.account));
    assert.deepEqual(Object.keys(map).sort(),['accounts','endedAt','matchId','startedAt']);
    assert(Date.parse(map.startedAt)<Date.parse(map.endedAt));
  }
});
