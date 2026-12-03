import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {HeroesSchema, LeaguesSchema, MatchSchema, parseSource} from '../../packages/ingestion/dist/index.js';
import {sha} from './exposure-ledger-core.mjs';

const inventorySha = 'c14c493b62c919cb3b4edac56f255892c36319413fe2ae28ac82830cf6b7b5bb';
const gapsSha = '63008ddfe05adc1a5d724e75673ff4d3f9c98f18bb5c0d76d1f2e09e4338c769';
const archives = [
  ['kidaro.json','ad2621b1cf55f52f7fa1793eae012a991743d3221e2571bcd5944d206e1b8844'],
  ['s304-kidaro-prior-details.json','3f23d502ea8b6d108b8845cfcd7004734ba4615ed19dc98d4eb0279cc80a5092']
];

async function pinned(file, expected) {
  const bytes = await readFile(file);
  assert.equal(sha(bytes), expected, 'snapshot_digest_mismatch');
  return JSON.parse(bytes);
}

export function compareHistory(match, prior, metadata) {
  assert.deepEqual([prior.isPro, prior.ingestState, prior.outcome.status], [true,'accepted','verified']);
  assert.deepEqual([match.match_id, match.start_time*1e6, (match.start_time+match.duration)*1e6,
    match.radiant_win, match.leagueid, match.radiant_team_id, match.dire_team_id],
  [prior.matchId, Number(prior.startedAtUs), Number(prior.endedAtUs), prior.radiantWin,
    metadata.leagueId, metadata.radiantProviderTeamId, metadata.direProviderTeamId]);
  const slots = match.players.map(p => ({playerSlot:p.player_slot,sourceAccountId:p.account_id}))
    .sort((a,b) => a.playerSlot-b.playerSlot);
  assert.deepEqual(slots, prior.players);
  assert.deepEqual(slots.map(s => s.playerSlot), [0,1,2,3,4,128,129,130,131,132]);
  assert(slots.every(s => s.sourceAccountId != null));
  assert.equal(new Set(slots.map(s => s.sourceAccountId)).size, 10);
  assert(match.players.every(p => p.hero_id > 0));
  assert.equal(new Set(match.players.map(p => p.hero_id)).size, 10);
}

function reference(observation, schema) {
  assert.equal(sha(observation.rawBody), observation.source.payloadSha256);
  return {source:observation.source, data:schema.parse(JSON.parse(observation.rawBody))};
}

async function prepare(gapsFile, inventoryFile, dir, out) {
  const gaps = new Set((await pinned(gapsFile, gapsSha)).absentMapIds);
  const inv = await pinned(inventoryFile, inventorySha);
  const rows = inv.source.candidates.filter(r => gaps.has(r.matchId));
  const registry = JSON.parse(await readFile(join(dir,'registry.json'), 'utf8'));
  assert.equal(rows.length, 24);
  assert.deepEqual(rows.map(r => r.matchId).sort(), [...registry.known].sort());
  const archived = new Map();
  let references;
  for (const [file, archiveSha256] of archives) {
    const pack = await pinned(join(dir,file), archiveSha256);
    references ??= {heroes:reference(pack.heroes, HeroesSchema), leagues:reference(pack.leagues, LeaguesSchema)};
    for (const row of pack.details) {
      if (!gaps.has(String(row.mapId))) continue;
      assert(!archived.has(String(row.mapId)));
      archived.set(String(row.mapId), {observation:row.observation,archiveSha256});
    }
  }
  const maps = [];
  for (const prior of rows) {
    const id = prior.matchId;
    const archive = archived.get(id);
    const {source,projection} = archive ? parseSource(archive.observation,id)
      : JSON.parse(await readFile(join(dir,id+'.json'), 'utf8'));
    assert.equal(source.endpoint, '/matches/'+id);
    assert.equal(source.knownAt, null);
    if (archive) assert.equal(source.payloadSha256, prior.outcome.sourceEvidence.payloadSha256);
    const match = MatchSchema.parse(projection);
    compareHistory(match, prior, inv.metadata.find(row => row.matchId===id));
    // Validate the allowlist even for locally cached projections before sharing bytes.
    const rawBody = JSON.stringify(projection);
    const parsed = parseSource({source:{...source,payloadSha256:sha(rawBody)},rawBody},id);
    assert.deepEqual(parsed.projection, projection);
    assert.deepEqual(parsed.issues, []);
    for (const action of match.picks_bans ?? []) {
      assert(Object.keys(action).every(key => ['team','hero_id','is_pick','order'].includes(key)));
    }
    maps.push({id, archiveSha256:archive?.archiveSha256??null,
      pc2ReceiptSha256:prior.outcome.sourceEvidence.payloadSha256, source, projection});
  }
  const bytes = Buffer.from(JSON.stringify({format:'shared-pro-map-history-v1',pc2InventorySha256:inventorySha,
    exposureCheckedAt:registry.at,...references,maps})+'\n');
  await writeFile(out,bytes,{flag:'wx'});
  console.log(JSON.stringify({maps:maps.length,sha256:sha(bytes)}));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  assert.equal(args.length,4,'Expected GAPS.json PC2_INVENTORY.json CAPTURE_DIR NEW_PACKAGE.json');
  await prepare(...args);
}
