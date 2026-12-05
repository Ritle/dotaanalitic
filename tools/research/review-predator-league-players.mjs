import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {createProviderRuntime} from '../../packages/ingestion/dist/index.js';
import {readQualifierStratz, verifyQualifierMap} from '../../apps/worker/dist/qualifier-sources.js';
import inventory from '../../docs/evidence/predator-league-2026-stage.json' with {type:'json'};

const [reportPath, stagesPath] = process.argv.slice(2);
assert(reportPath && stagesPath && process.argv.length === 4, 'Expected report and catalogue output paths');
const hash = data => createHash('sha256').update(data).digest('hex');
const slotsPath = '.tools/predator-18999-slots.json';
const slotsBytes = await readFile(slotsPath);
assert.equal(hash(slotsBytes), inventory.sourceSha256[slotsPath]);
const sourceSlots = JSON.parse(slotsBytes).rows;
const targets = inventory.maps.filter(map => map.missingInPriorAudit && map.pandaGameId);
const directory = '.tools/predator-18999-protocols';
await mkdir(directory, {recursive:true});

async function cached(key, load) {
  const file = directory+'/'+key+'.json';
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const receipt = await load();
  await writeFile(file, JSON.stringify(receipt), {flag:'wx', mode:0o600});
  return receipt;
}

const runtime = createProviderRuntime(process.env, 25);
const token = process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i, '');

async function loadStratz(matchId) {
  assert(token, 'Missing STRATZ token');
  for (let attempt = 0; ; attempt++) {
    try {
      return await readQualifierStratz(runtime.db, token, matchId);
    } catch (error) {
      if (error.reason === 'missing_source') return {issue:error.reason, fetchedAt:new Date().toISOString()};
      if (error.reason !== 'rate_limited' || attempt >= 5 || error.retryAfterMs > 65000) throw error;
      await delay(Math.max(1000, error.retryAfterMs + 150));
    }
  }
}

const confirmed = [];
const maps = [];
try {
  for (const target of targets) {
    const id = target.matchId;
    const od = await cached(id+'-od', async () => {
      const {data, source} = await runtime.client.getMatch(id);
      return {data, sha:source.payloadSha256, fetchedAt:source.fetchedAt};
    });
    const native = await cached(id+'-stratz', () => loadStratz(id));
    const slots = (od.data.players ?? []).map(player => ({
      slot:player.player_slot, account:player.account_id, hero:player.hero_id,
    }));
    const expected = sourceSlots.filter(row => row.match_id === id).map(row => ({
      slot:row.player_slot, account:row.account_id, hero:row.hero_id,
    }));
    assert.equal(expected.length, 10);
    slots.sort((a,b) => a.slot-b.slot);
    const checkedAt = [od.fetchedAt, native.fetchedAt].sort().at(-1);
    const proof = {matchId:id, openDotaSha256:od.sha, stratzSha256:native.sha ?? null,
      openDotaFetchedAt:od.fetchedAt, stratzFetchedAt:native.fetchedAt, status:'verified'};
    maps.push(proof);
    try {
      assert.deepEqual(slots, expected);
      assert.equal(od.data.series_id, target.seriesId);
      assert.equal(od.data.duration, target.duration);
      if (native.issue) {
        proof.status = native.issue;
        continue;
      }
      const result = verifyQualifierMap(od.data, native.map, inventory.leagueId, id,
        new Date(0), new Date(checkedAt), checkedAt);
      assert(result.radiant.accounts?.length === 5 && result.dire.accounts?.length === 5);
      confirmed.push({matchId:id, startedAt:result.startedAt, endedAt:result.endedAt,
        accounts:[...result.radiant.accounts, ...result.dire.accounts]});
    } catch (error) {
      proof.status = error.reason ?? 'incomplete_or_conflicting_slots';
    }
  }
} finally {
  await runtime.close();
}
const reviewedAt = maps.flatMap(map => [map.openDotaFetchedAt, map.stratzFetchedAt]).sort().at(-1);
const report = {tournamentId:inventory.stageId, leagueId:inventory.leagueId, reviewedAt,
  sourceInventorySha256:hash(await readFile('docs/evidence/predator-league-2026-stage.json')), maps};
const stages = confirmed.length ? [{tournamentId:inventory.stageId, externalLeagueId:inventory.leagueId,
  stage:'Asia Pacific Predator League 2026 \u00b7 \u041f\u043b\u0435\u0439-\u043e\u0444\u0444',
  reviewedAt, revision:hash(JSON.stringify([report, confirmed])), maps:confirmed}] : [];
await writeFile(reportPath, JSON.stringify(report,null,2)+'\n', {flag:'wx'});
await writeFile(stagesPath, JSON.stringify(stages,null,2)+'\n', {flag:'wx'});
console.log({checked:maps.length, confirmed:confirmed.length, accounts:new Set(confirmed.flatMap(map => map.accounts)).size,
  issues:maps.filter(map => map.status !== 'verified').map(map => [map.matchId, map.status])});
