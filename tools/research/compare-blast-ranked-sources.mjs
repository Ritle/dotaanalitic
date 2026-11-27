import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {createDatabase, sql} from '../../packages/db/dist/index.js';
import {RankedPracticeObservationSchema} from '../../packages/contracts/dist/index.js';
import {RankedPracticeSourceError} from '../../packages/ingestion/dist/index.js';
import {readConfig} from '../../apps/api/dist/config.js';
import {RankedPracticeService} from '../../apps/api/dist/modules/catalog/ranked-practice.js';

const pilotSha256 = '8ab6651b37149f0fbfeae15754c4c521638093e0f0be57b3f9002ae7abccb016';
const pilotBytes = readFileSync('.tools/h2-ranked-blast-pilot-20261128.json');
assert.equal(createHash('sha256').update(pilotBytes).digest('hex'), pilotSha256);
const output = '.tools/h2-ranked-blast-stratz-20261128.json';
assert(!existsSync(output), 'Report already exists');
const pilot = JSON.parse(pilotBytes);
const teams = new Set(pilot.players.map(player => player.teamId));
const sample = [...teams].map(teamId =>
  pilot.players.find(player => player.teamId === teamId && player.coverage.receivedRows === 0));
sample.push(pilot.players.find(player => player.games > 0));
assert.deepEqual(sample.map(player => player.accountId), ['103735745','152962063','86698277','106573901','73401082']);

const config = readConfig();
assert(config.RANKED_PRACTICE_ENABLED && config.STRATZ_API_TOKEN, 'STRATZ ranked reader unavailable');
const db = createDatabase(process.env.DATABASE_URL);
const reader = new RankedPracticeService(db, config).createReader('stratz');
const results = [];
try {
  for (const player of sample) {
    const {rows} = await sql`SELECT payload FROM ranked_practice_observations
      WHERE id=${player.observationId}::uuid AND account_id=${player.accountId}::bigint
        AND player_id=${player.playerId}::bigint AND provider='opendota'`.execute(db);
    const original = RankedPracticeObservationSchema.parse(rows[0]?.payload);
    assert.equal(original.accountId, player.accountId);
    assert.equal(original.cutoffAt, player.cutoffAt);
    assert.equal(original.fromAt, player.fromAt);
    assert.deepEqual(original.receipts, player.receipts);
    assert.equal(original.maps.length, player.games);
    let capture;
    try {
      capture = await reader.read(player.accountId, player.cutoffAt);
    } catch (error) {
      if (!(error instanceof RankedPracticeSourceError)) throw error;
      results.push({accountId:player.accountId, name:player.name, error:error.code});
      break;
    }
    const observation = capture.observation;
    assert.equal(observation.fromAt, original.fromAt);
    assert.equal(observation.cutoffAt, original.cutoffAt);
    assert.deepEqual(observation.filters, original.filters);
    const openDotaIds = new Set(original.maps.map(map => map.matchId));
    const stratzIds = new Set(observation.maps.map(map => map.matchId));
    results.push({
      name: player.name, accountId: player.accountId, teamId: player.teamId,
      openDotaObservationId: player.observationId, openDotaMaps: original.maps,
      sharedIds: [...openDotaIds].filter(id => stratzIds.has(id)),
      additionalIds: [...stratzIds].filter(id => !openDotaIds.has(id)),
      missingIds: [...openDotaIds].filter(id => !stratzIds.has(id)),
      stratz: capture
    });
    if (observation.coverage.stopReason) break;
  }
  const report = {format:'blast-ranked-source-comparison-v1', pilotSha256,
    sampleAccountIds:sample.map(player => player.accountId), finishedAt:new Date().toISOString(), results};
  const bytes = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(output, bytes, {flag:'wx'});
  console.log('SHA-256', createHash('sha256').update(bytes).digest('hex'));
  console.table(results.map(({name, stratz, sharedIds, additionalIds, missingIds, error}) => ({
    name, rows:stratz?.observation.coverage.receivedRows, maps:stratz?.observation.maps.length,
    shared:sharedIds?.length, additional:additionalIds?.length, missing:missingIds?.length, error
  })));
} finally {
  await db.destroy();
}
