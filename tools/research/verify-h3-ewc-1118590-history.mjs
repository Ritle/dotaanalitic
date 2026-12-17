/** Offline receipt verification in a disposable local clone. No provider or registry writes. */
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDatabase, OutcomeVerifier, readAccountEvidence, resolveIdentity, SeriesProvisionRepository, sql}
  from '../../packages/db/dist/index.js';
import {HeroesSchema, IngestionService, LeaguesSchema} from '../../packages/ingestion/dist/index.js';
import {assertIsolatedTarget} from './post-draft-history-replay.mjs';
import {sha} from './post-draft-dataset.mjs';

const [base, cache, out] = process.argv.slice(2);
assert(base && cache && out && process.argv.length === 5, 'Expected archive root, receipts directory and new output');
globalThis.fetch = async () => { throw Error('provider_http_forbidden'); };
async function pinned(path, checksum) {
  const b = await readFile(path);
  assert.equal(sha(b), checksum, path);
  return JSON.parse(b);
}
const sources = await pinned('docs/evidence/s3-04-h3-ewc-1118590-sources.json', 'feae3ba172eff314738d6b421dd636aaab9c7a8df14a95c27598e2e950a11718');
const {history, target, cutoffAt} = await pinned('docs/evidence/s3-04-h3-ewc-1118590-scope.json', sources.scopeSha256);
const ids = Object.values(history).flat();
assert.deepEqual(Object.keys(sources.receipts).sort(), [...ids].sort());
const {references} = await pinned(join(base, 's304-import-plan-capture.json'),
  'e1e734ea7def26194204581a1d22651b4746f27b29bc93e1c8ac47fe3d781696');
function reference(endpoint, schema) {
  const rows = references.filter(r => r.endpoint === endpoint);
  assert.equal(rows.length, 1);
  const [r] = rows;
  return {data:schema.parse(r.source_payload), cachedReferenceId:r.id, source:{
    provider:'opendota', endpoint, adapterVersion:r.adapter_version, payloadSha256:r.payload_sha256,
    fetchedAt:r.fetched_at, knownAt:null, attempts:0}};
}
const provider = {
  async getHeroes() {return reference('/heroes', HeroesSchema);},
  async getLeagues() {return reference('/leagues', LeaguesSchema);},
  async getMatchSource(id) {
    assert(ids.includes(id));
    const {openDota, savedAt} = sources.receipts[id];
    const rawBody = await readFile(join(cache, 'opendota-' + id + '.json'), 'utf8');
    assert.equal(sha(rawBody), openDota);
    const data = JSON.parse(rawBody);
    assert.equal(String(data.match_id), id);
    assert(history[data.series_id].includes(id) && data.game_mode === 2 && data.lobby_type === 1);
    assert((data.start_time + data.duration) * 1000 < Date.parse(cutoffAt));
    return {rawBody, data, source:{provider:'opendota', endpoint:'/matches/' + id, adapterVersion:'opendota-provider-v2',
      payloadSha256:openDota, fetchedAt:savedAt, knownAt:null, attempts:0}};
  }
};
const us = iso => String(BigInt(Date.parse(iso)) * 1000n);
async function verify(db) {
  const protectedIds = [...ids, ...Object.values(target).flat()];
  assert.equal((await sql`SELECT 1 FROM training_dataset_maps
    WHERE match_id IN (${sql.join(protectedIds)}) AND split='test'`.execute(db)).rows.length, 0);
  const importer = new IngestionService(db, provider);
  for (const id of ids) {
    const r = await importer.ingest(id);
    assert.equal(r.status, 'accepted', JSON.stringify({id, issues:r.issues}));
    assert.equal(r.duplicate, false);
  }
  const repo = new SeriesProvisionRepository(db);
  const request = {providerSeriesIds:Object.keys(history), snapshotAt:new Date().toISOString()};
  const preview = await repo.preview(request);
  assert.equal(preview.status, 'ready', JSON.stringify(preview.groups.map(g => [g.providerSeriesId,g.reasons])));
  for (const g of preview.groups) assert.deepEqual([...g.mapIds].sort(), history[g.providerSeriesId]);
  const applied = await repo.apply(request, preview.fingerprint);
  assert.equal(applied.created, 4);
  assert.equal((await repo.apply(request, preview.fingerprint)).status, 'already_applied');
  for (const id of ids) assert.equal((await importer.ingest(id)).status, 'accepted');
  for (const id of ids) assert.equal((await importer.ingest(id)).duplicate, true);
  const verifier = new OutcomeVerifier(db), at = new Date().toISOString(), maps = [], heroes = {};
  for (const id of ids) {
    const {data} = await provider.getMatchSource(id);
    const r = await verifier.verifyProMap({matchId:id, snapshotAt:at, teamASide:'radiant'});
    assert.equal(r.status, 'verified', JSON.stringify({id, reasons:r.reasons}));
    assert.equal(r.seriesId, applied.mappings.find(m => m.providerSeriesId === String(data.series_id)).seriesId);
    assert.equal(r.teamAWon, data.radiant_win);
    assert.equal(r.sourceEvidence.payloadSha256, sources.receipts[id].openDota);
    const {rows} = await sql`SELECT player_id::text AS "playerId", source_account_id::text AS "accountId",
      player_slot AS slot, hero_id AS "heroId" FROM match_players WHERE match_id=${id} ORDER BY player_slot`.execute(db);
    assert.deepEqual(rows.map(p => p.slot), [0,1,2,3,4,128,129,130,131,132]);
    assert.deepEqual(rows.map(p => [p.slot,p.accountId,p.heroId]),
      data.players.map(p => [p.player_slot,String(p.account_id),p.hero_id]).sort((a,b) => a[0]-b[0]));
    assert.equal(new Set(rows.map(p => p.playerId)).size, 10);
    const proof = await readAccountEvidence(db, rows.map(p => p.accountId));
    for (const p of rows) {
      const identity = resolveIdentity(proof, p.accountId, null);
      assert.equal(identity.status, 'verified');
      assert.equal(identity.playerId, p.playerId);
    }
    const members = rows.map(({playerId,accountId}) => ({playerId,accountId}));
    heroes[id] = rows;
    maps.push({matchId:id, seriesKey:'opendota:' + data.series_id, startedAtUs:us(r.startedAt),
      completedAtUs:us(r.completedAt), isPro:true, teamA:members.slice(0,5), teamB:members.slice(5),
      teamAWon:r.teamAWon, outcomeReceiptId:r.outcomeReceiptId, payloadSha256:r.sourceEvidence.payloadSha256,
      fetchedAtUs:us(r.sourceEvidence.receiptFetchedAt), labelVerifiedAtUs:us(r.labelVerifiedAt), factClocks:[]});
  }
  return {format:'h3-ewc-1118590-verified-history-v1', at, maps, heroes};
}

const url = new URL(process.env.DATABASE_URL);
assert(['localhost','127.0.0.1'].includes(url.hostname) && url.pathname === '/dota_analytics' && !url.search);
const name = 'codex_s304_dry_' + randomBytes(8).toString('hex');
const clone = new URL(url), admin = new URL(url);
clone.pathname = '/' + name;
admin.pathname = '/postgres';
assertIsolatedTarget(url.href, clone.href, name, name);
const controller = createDatabase(admin.href);
let created = false, copy, result;
try {
  await sql`CREATE DATABASE ${sql.id(name)} TEMPLATE dota_analytics`.execute(controller);
  created = true;
  copy = createDatabase(clone.href);
  const current = (await sql`SELECT current_database() AS name`.execute(copy)).rows[0].name;
  assertIsolatedTarget(url.href, clone.href, name, current);
  result = await verify(copy);
} finally {
  try {
    await copy?.destroy();
    if (created) await sql`DROP DATABASE ${sql.id(name)}`.execute(controller);
  } finally {await controller.destroy();}
}
const bytes = JSON.stringify(result);
await writeFile(out, bytes, {flag:'wx'});
console.log(JSON.stringify({verified:result.maps.length, at:result.at, sha256:sha(bytes)}));
