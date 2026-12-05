import assert from 'node:assert/strict';

const slots = [0,1,2,3,4,128,129,130,131,132];

export function mapAccounts(map) {
  const players = map.slots.toSorted(([a], [b]) => a - b);
  assert.deepEqual(players.map(([slot]) => slot), slots, 'expected ten occupied slots');
  const ids = players.map(([, id]) => id);
  assert(ids.every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id)));
  assert.equal(new Set(ids).size, 10, 'duplicated account');
  return ids;
}

/** Observed lower bounds within the supplied pro-map corpus, by numeric account. */
export function practiceAtStart(first, history, teams) {
  assert(Number.isSafeInteger(first.start) && Number.isInteger(first.versionId));
  const firstAccounts = mapAccounts(first);
  const sideKeys = sides => sides.map(ids => ids.toSorted().join('/')).toSorted();
  assert.deepEqual(sideKeys(teams), sideKeys([firstAccounts.slice(0,5), firstAccounts.slice(5)]),
    'target teams must match the two first-map lineups');
  const counts = new Map(teams.flat().map(id => [id, 0]));
  const seen = new Set();
  for (const map of history) {
    assert(!seen.has(map.id), 'duplicate history map');
    seen.add(map.id);
    assert(Number.isSafeInteger(map.start) && Number.isSafeInteger(map.end) && map.start < map.end);
    if (map.series === first.series || map.end >= first.start || map.versionId !== first.versionId) continue;
    for (const id of mapAccounts(map)) {
      if (counts.has(id)) counts.set(id, counts.get(id) + 1);
    }
  }
  return teams.map(team => team.map(accountId => ({accountId, maps:counts.get(accountId)})));
}
