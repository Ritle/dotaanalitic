import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {requestExplorer} from './clock-source-http.mjs';
import {pinned, sha} from './research-inputs.mjs';

const [root, mode, scope] = process.argv.slice(2);
assert(root && ['capture', 'replay'].includes(mode));
assert(scope === undefined || scope === 'aomine');
const extra = scope === 'aomine';
const prior = extra
  ? (await pinned(join(root,'aomine-history-audit-r2.json'), 'f78b3cabbba1ae3938e2a4251d76fa8076c6fb070b31f98fc6552c0fd64734ea')).output
    .filter(r => r.status === 'participation_confirmed').map(r => ({...r, status:'confirmed', valveSha256:r.proofSha256}))
  : (await pinned(join(root, 'bo3-738-valve-history.json'), '655a795e3ca38240742b98bd342e7cef294828ca4665d44add880f0af2177b22')).checked;
const ids = prior.map(r => r.id).sort();
assert(ids.length === (extra ? 7 : 56) && ids.every(id => /^[1-9]\d{0,18}$/.test(id)) && new Set(ids).size === ids.length);
const sql = `SELECT match_id::text AS id, series_id::text AS series, leagueid::text AS league, start_time, duration,
  radiant_team_id::text AS radiant, dire_team_id::text AS dire, radiant_win
  FROM matches WHERE match_id IN (${ids.join(',')}) ORDER BY match_id`;
const file = join(root, extra ? 'aomine-history-results-explorer.json' : 'bo3-738-history-results-explorer.json');
let receipt;
try {
  const saved = await readFile(file);
  if (mode === 'replay') assert.equal(sha(saved), extra
    ? 'ae4f10a31788d1234fdb84671697076626f4eb486a2325182fa9456779880c7f'
    : '3eb455b8c820430499474b071346fdbd31721760000817378f99a574a3b89cae');
  receipt = JSON.parse(saved);
}
catch (error) {
  if (error.code !== 'ENOENT' || mode !== 'capture') throw error;
  const uri = new URL(process.env.DATABASE_URL);
  assert(['localhost','127.0.0.1'].includes(uri.hostname) && ['/dota_analytics','/dota_analytics_current'].includes(uri.pathname));
  const db = createDatabase(uri.href);
  try {
    const budget = new PostgresProviderBudget(db, {rpm:Number(process.env.OPENDOTA_RPM_BUDGET ?? 45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET ?? 2000), monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET ?? 45000)});
    receipt = await requestExplorer(sql, budget);
    await writeFile(file, JSON.stringify(receipt)+'\n', {flag:'wx'});
  } finally { await db.destroy(); }
}
assert.equal(receipt.query, sql);
assert.equal(sha(receipt.body), receipt.sha256);
const payload = JSON.parse(receipt.body);
assert.equal(payload.err, null);
assert.deepEqual(payload.rows.map(r => r.id).sort(), ids);
for (const row of payload.rows) {
  const priorMap = prior.find(m => m.id === row.id);
  assert.equal(priorMap.status, 'confirmed');
  const valve = JSON.parse(await readFile(join(root, extra ? 'aomine-valve' : 'valve-history', row.id+'.json')));
  assert.equal(sha(valve.body), priorMap.valveSha256);
  const map = JSON.parse(valve.body);
  assert.equal(String(map.match_id), row.id);
  assert.equal(row.series, priorMap.seriesId);
  assert.equal(row.league, priorMap.leagueId);
  assert.equal(String(map.tourney.radiant_team_id), row.radiant);
  assert.equal(String(map.tourney.dire_team_id), row.dire);
  assert.equal(map.start_time, row.start_time);
  assert.equal(map.duration, row.duration);
  assert(Date.parse(receipt.fetchedAt) >= (row.start_time + row.duration) * 1000);
  assert.equal(typeof row.radiant_win, 'boolean');
  assert.equal(map.match_outcome, row.radiant_win ? 2 : 3, 'winner differs for '+row.id);
}
console.log({confirmedEarlierResults:payload.rows.length, sourceSha256:receipt.sha256});
