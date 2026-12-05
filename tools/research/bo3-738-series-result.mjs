import assert from 'node:assert/strict';

/** Orient the score to the first map's Radiant team even when sides switch. */
export function scoreVerifiedBo3(maps) {
  assert([2, 3].includes(maps.length), 'expected two or three maps');
  const teams = [maps[0].radiant, maps[0].dire];
  assert(teams.every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id)));
  assert.notEqual(teams[0], teams[1]);
  const score = [0, 0];
  for (const map of maps) {
    assert(!score.includes(2), 'map follows the decisive win');
    assert.deepEqual([map.radiant, map.dire].sort(), [...teams].sort());
    assert.equal(typeof map.radiant_win, 'boolean');
    const winner = map.radiant_win ? map.radiant : map.dire;
    score[teams.indexOf(winner)]++;
  }
  assert(score.includes(2), 'series is unfinished');
  return {teams, score, teamAWon: score[0] === 2};
}
