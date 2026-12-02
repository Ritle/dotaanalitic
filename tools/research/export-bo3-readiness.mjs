import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import pg from 'pg';
import { CatalogIdSchema } from '../../packages/contracts/dist/index.js';

const [edition, output, ...extras] = process.argv.slice(2);
const editionId = CatalogIdSchema.parse(edition);
assert(output && !extras.length, 'Expected a PandaScore edition ID and a new output path');
assert(process.env.DATABASE_URL, 'DATABASE_URL is required');

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  await client.query("SET LOCAL statement_timeout = '15s'");
  const { rows } = await client.query(`
    SELECT b.provider_match_id::text AS "providerMatchId",b.provider_tournament_id::text AS "providerTournamentId",
      b.observed_at AS "observedAt",b.scheduled_at AS "scheduledAt",b.opponents,
      coalesce(p.page,1) AS "page",coalesce(s.id,p.id)::text AS "scheduleObservationId",
      coalesce(s.source_fetched_at,p.source_fetched_at) AS "sourceFetchedAt",
      coalesce(s.snapshot_sha256,p.snapshot_sha256) AS "scheduleSha256"
    FROM bo3_readiness_observations b
    LEFT JOIN upcoming_source_observations s ON s.id=b.schedule_observation_id
    LEFT JOIN upcoming_page_observations p ON p.id=b.page_observation_id
    WHERE b.provider_edition_id=$1::bigint ORDER BY b.observed_at,b.id
  `, [editionId]);
  await writeFile(output, JSON.stringify({ format: 'bo3-readiness-observations-v1', editionId, rows }, null, 2) + '\n', { flag: 'wx' });
  console.log(`BO3 readiness observations: ${rows.length}`);
} catch (error) {
  console.error(error.code ?? 'export_failed');
  process.exitCode = 1;
} finally {
  await client.end();
}
