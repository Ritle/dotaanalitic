import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned, sha} from './bo3-premier-details.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';


export const inventorySha = 'c36e516b7b8974b761139eadc181e242d5bb20c4e091e3003ea78f3670b5ad43';
export const loadInventory = () => pinned('docs/evidence/s3-09-bo3-fresh-history-inventory.json', inventorySha);
const validId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);

export function sourceQuery(mode, ids) {
  assert(ids.length > 0 && ids.length <= 258 && ids.every(validId));
  const list = ids.join(',');
  if (mode === 'editions') {
    return `SELECT match_id::text AS id, leagueid::text AS league, series_id::text AS series,
      radiant_team_id::text AS radiant, dire_team_id::text AS dire, start_time, duration
      FROM matches WHERE leagueid IN (${list}) ORDER BY match_id LIMIT 3000`;
  }
  if (mode === 'membership') {
    // Include siblings outside the original 30-day search or with different players.
    return `SELECT match_id::text AS id, leagueid::text AS league, series_id::text AS series,
      start_time, duration FROM matches WHERE match_id IN (${list})
      OR series_id IN (SELECT series_id FROM matches WHERE match_id IN (${list}) AND series_id > 0)
      ORDER BY match_id LIMIT 3000`;
  }
  assert.equal(mode, 'outcomes');
  return `SELECT m.match_id::text AS id, m.leagueid::text AS league, m.series_id::text AS series,
    m.start_time, m.duration, m.radiant_win, m.radiant_team_id::text AS radiant, m.dire_team_id::text AS dire,
    m.lobby_type, l.tier, (SELECT json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot)
      FROM player_matches p WHERE p.match_id=m.match_id) AS players
    FROM matches m JOIN leagues l ON l.leagueid=m.leagueid WHERE m.match_id IN (${list}) ORDER BY m.match_id`;
}
export function verifyPage(receipt, query) {
  assert.equal(receipt.query, query);
  assert.equal(sha(receipt.body), receipt.sha256);
  assert(Number.isFinite(Date.parse(receipt.fetchedAt)));
  const data = JSON.parse(receipt.body);
  assert.equal(data.err, null);
  assert.equal(data.rows.length, data.rowCount);
  assert(data.rowCount < 3000 && new Set(data.rows.map(row => row.id)).size === data.rowCount);
  return data.rows;
}
async function capture() {
  const [mode, output, gatePath, gateDigest] = process.argv.slice(2);
  const inventory = await loadInventory();
  let ids = inventory.maps.map(m => m.id);
  if (mode === 'editions') ids = [...new Set(inventory.maps.map(m => m.league))];
  if (mode === 'outcomes') {
    const gate = await pinned(gatePath, gateDigest);
    const {verifyCurrentGate} = await import('./bo3-fresh-paired-screen.mjs');
    await verifyCurrentGate(gate, inventory);
    ids = gate.allowed;
  }
  const query = sourceQuery(mode, ids);
  function validate(receipt) {
    const rows = verifyPage(receipt,query);
    if (mode === 'outcomes') {
      assert.deepEqual(rows.map(r=>r.id).sort(),ids.toSorted(),'outcomes outside the approved list');
      assert(rows.every(r=>typeof r.radiant_win === 'boolean'),'missing map winner');
    }
    return rows.length;
  }
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const budget = new PostgresProviderBudget(db, {rpm:Number(process.env.OPENDOTA_RPM_BUDGET ?? 45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET ?? 2000), monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET ?? 45000)});
    let receipt;
    try { receipt = JSON.parse(await readFile(output)); }
    catch(error) {
      if (error.code !== 'ENOENT') throw error;
      receipt = await requestExplorer(query, budget);
      validate(receipt);
      await writeFile(output, JSON.stringify(receipt) + '\n', {flag:'wx'});
    }
    console.log({mode, rows:validate(receipt), sha256:receipt.sha256});
  } finally { await db.destroy(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  capture().catch(error => { console.error(error.message); process.exitCode = 1; });
}
