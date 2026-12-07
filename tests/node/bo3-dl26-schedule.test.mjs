import test from 'node:test';
import assert from 'node:assert/strict';
import {projectGroups,roundRobins} from '../../tools/research/reconcile-dl26-schedule.mjs';

function fixture() {
  const rows = [];
  for (const stage of [16684,16685,16741]) {
    for (let a=1; a<=8; a++) for (let b=a+1; b<=8; b++) {
      rows.push({id:rows.length+1,stage,format:stage===16741 ? 3 : 2,
        teams:['team '+a,'team '+b],beginAt:new Date(rows.length*3600000).toISOString()});
    }
  }
  return rows;
}

test('records an additional group BO3 after all 28 pairings, including swapped sides', () => {
  const rows = fixture();
  rows.push({...rows[28],id:99,beginAt:'2025-05-22T15:00:00Z',teams:[...rows[28].teams].reverse(),format:3});
  const schedule = projectGroups({rows});
  assert(schedule.rows.every(m => !('teams' in m)));
  assert.deepEqual(roundRobins(schedule).map(g => g.additionalMeetings),[[],['99'],[]]);
  assert.deepEqual(projectGroups({rows:[{stage:16742,teams:['x','y']}]}).rows,[{stage:16742}]);
});

test('rejects a missing pair or a repeated pairing before the full round robin', () => {
  const rows = fixture();
  assert.throws(() => roundRobins(projectGroups({rows:rows.slice(1)})),/Incomplete/);
  rows[1] = {...rows[1],teams:rows[0].teams};
  assert.throws(() => roundRobins(projectGroups({rows})),/Extra match/);
});
