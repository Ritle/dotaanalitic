import assert from 'node:assert/strict';
import test from 'node:test';
import {nativeLinks} from '../../tools/research/bo3-archive-map-native-links.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

const targets = ['10', '11', '12', '13', '14', '15'];
const parent = {mapIds: targets, seriesKeys: ['["pandascore","90"]', '["opendota","91"]']};
const row = (map, series, league = '5') => ({map, series, league});
function page(rows) {
  const url = new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql', 'SELECT match_id::text AS map,leagueid::text AS league,series_id::text AS series FROM matches WHERE match_id IN (10,11,12,13,14,15) ORDER BY match_id LIMIT 7');
  const body = JSON.stringify({err: null, rowCount: rows.length, rows});
  return {url: url.href, batch: targets, body, sha256: sha(body)};
}

test('two maps can exclude one whole new native series while provider namespaces stay separate', () => {
  const p = page([row('10','90'), row('11','90'), row('12','91'), row('13','0'), row('14','93',null)]);
  assert.deepEqual(nativeLinks([p], targets, parent), {
    linkedMaps: 3, distinctSeries: 2, addedKeys: ['["opendota","90"]'],
    missingMap: ['15'], unknownSeries: ['13'], unknownLeague: ['14']
  });
});

test('a duplicate, foreign map, conflicting league or changed response cannot extend the ledger', () => {
  for (const rows of [[row('10','90'), row('10','91')], [row('99','90')], [row('10','90'), row('11','90','6')]]) {
    assert.throws(() => nativeLinks([page(rows)], targets, parent));
  }
  const p = page([row('10',null)]);
  assert.throws(() => nativeLinks([{...p, body: p.body + ' '}], targets, parent));
  assert.throws(() => nativeLinks([p], targets, {...parent, mapIds: targets.slice(1)}));
});
