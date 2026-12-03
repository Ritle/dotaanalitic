import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

// Parent rows precede their dependants. Only these columns leave the source.
export const selections = {
  app_users: 'id login is_active account_role created_at updated_at',
  teams: 'id opendota_team_id name tag created_at updated_at synced_at',
  players: 'id opendota_account_id nickname created_at updated_at synced_at',
  provider_team_catalogue: 'provider external_team_id team_id source recorded_at',
  expected_roster_catalogue_bindings: 'id owner_user_id request_id provider_team_id team_id revision recorded_at request binding',
  provider_player_links: 'id owner_user_id provider external_player_id player_id account_id binding_id recorded_at',
  role_profile_bindings: 'owner_user_id request_id team_id revision binding recorded_at',
  owner_lineup_templates: 'id team_id revision owner_user_id owner_login request_id lineup request confirmed_at',
  automatic_lineup_roles: 'id team_id binding_id player_ids account_ids lineup evidence policy_version recorded_at expires_at',
  player_comparison_accounts: 'id primary_id additional_id owner_id source_url confirmed_at revoked_at',
  tournament_history_organizations: 'owner_user_id panda_team_id opendota_team_id tournament_id roster_sha256 match_ids confirmed_at',
  stage_history_organizations: 'decision_id owner_user_id tournament_id panda_team_id opendota_team_id league_id match_ids evidence_sha256 reviewed_at roster_sha256 confirmed_at revoked_at',
  upcoming_source_observations: 'id cache_key provider source_endpoint source_payload_sha256 source_fetched_at recorded_at snapshot_sha256 snapshot_text',
  upcoming_page_observations: 'id page source_endpoint source_payload_sha256 source_fetched_at recorded_at snapshot_sha256 snapshot_text',
  bo3_readiness_observations: 'id schedule_observation_id page_observation_id provider_match_id provider_tournament_id provider_edition_id observed_at scheduled_at opponents'
};
export const derived = {
  upcoming_source_observations: 'bo5_schedule_first',
  upcoming_page_observations: 'bo5_schedule_page',
  bo3_readiness_observations: 'bo3_readiness_confirmed_accounts'
};
export const operationalFields={...selections,tournament_history_organizations:
  selections.tournament_history_organizations+' decision_id revoked_at profile_sha256 profile_fetched_at'};
export const database = 'dota_operations_stage';
export const sessionSettings = "SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle TO 'ISO, YMD'; SET LOCAL search_path TO pg_catalog, public";

async function* batches(db, table, columns) {
  // PostgreSQL serializes bigint and timestamps without a JavaScript number/date round trip.
  await db.query(`DECLARE copy_rows NO SCROLL CURSOR FOR
    SELECT to_jsonb(r)::text AS body FROM (SELECT ${columns} FROM public.${table}) r
    ORDER BY to_jsonb(r)::text COLLATE "C"`);
  while (true) {
    const {rows} = await db.query('FETCH FORWARD 32 FROM copy_rows');
    if (!rows.length) break;
    yield rows.map(row => row.body);
  }
  // On an error the enclosing rollback closes the cursor and preserves the original error.
  await db.query('CLOSE copy_rows');
}

export async function fingerprint(db, table, columns, write) {
  const hash = createHash('sha256');
  let count = 0;
  for await (const batch of batches(db, table, columns)) {
    if (write) await write(batch);
    for (const body of batch) hash.update(body).update('\n');
    count += batch.length;
  }
  return {count, sha256: hash.digest('hex')};
}

export async function checkBootstrapContents(target) {
  const manifest=JSON.parse(await readFile(new URL('../../docs/evidence/pc1-operational-bootstrap-r1.json',import.meta.url),'utf8'));
  assert.equal(manifest.database,database);
  assert.equal(manifest.format,'pc1-operational-bootstrap-v1');
  assert.deepEqual(Object.keys(manifest.tables).sort(),Object.keys(selections).sort());
  for (const [table,fields] of Object.entries(selections)) {
    assert.deepEqual(await fingerprint(target,table,fields.split(' ').join(',')),manifest.tables[table], 'snapshot mismatch in '+table);
  }
  return {snapshot:manifest.format,verifiedTables:Object.keys(selections).length};
}
