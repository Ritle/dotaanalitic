import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pinned, sha} from './research-inputs.mjs';

const [output, ...extra] = process.argv.slice(2);
assert(output && !extra.length, 'expected a new output file');
const scheduleInput = ['.tools/s3-09-bo3-2022-schedule-input.json', 'f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d'];
const schedule = await pinned(...scheduleInput);
const study = await pinned('docs/evidence/s3-09-bo3-development-recency.json', '67d7ae19b2078078876afcba390ab830ffcf5dcd5988259b1511aec039ee042b');
const targetLeagues = new Set(schedule.base.sources.map(row => String(row.source.leagueId)));
const referenced = new Set(schedule.history.receipts.flatMap(batch => batch.rows.map(row => row.match_id)));
const maps = new Map();
for (const batch of schedule.history.groups) {
  for (const map of batch.rows) {
    assert.match(map.match_id, /^[1-9]\d*$/);
    assert(!maps.has(map.match_id) && !targetLeagues.has(String(map.leagueid)));
    assert.deepEqual(map.slots.map(slot => slot.player_slot), [0,1,2,3,4,128,129,130,131,132]);
    const accounts = map.slots.map(slot => slot.account_id);
    assert(accounts.every(account => /^[1-9]\d*$/.test(account) && account !== '4294967295'));
    assert.equal(new Set(accounts).size, 10);
    assert(!Object.hasOwn(map, 'radiant_win'));
    maps.set(map.match_id, {matchId: map.match_id, seriesId: map.series_id, leagueId: map.leagueid});
  }
}
for (const id of referenced) assert(maps.has(id));
const inventories = {};
for (const name of ['original', 'expanded']) {
  const input = study.inputs[name];
  const inventory = await pinned(...input);
  const ids = new Set(inventory.source.candidates.map(map => map.matchId));
  assert.equal(ids.size, inventory.source.candidates.length);
  inventories[name] = {input, maps: ids.size, matchingIds: [...maps.keys()].filter(id => ids.has(id)).sort()};
}
const report = {
  purpose: 'background_source_lookup_only', scheduleInput, referencedMaps: referenced.size,
  inventories, maps: [...maps.values()].sort((a,b) => a.matchId.localeCompare(b.matchId, 'en'))
};
const bytes = JSON.stringify(report, null, 2) + '\n';
await writeFile(output, bytes, {flag: 'wx'});
console.log(report.maps.length, 'background map IDs, sha256', sha(bytes));
