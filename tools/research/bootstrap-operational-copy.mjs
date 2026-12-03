import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';

// Parent rows precede their dependants. Only these columns leave the source.
const selections = {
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
const derived = {
  upcoming_source_observations: 'bo5_schedule_first',
  upcoming_page_observations: 'bo5_schedule_page',
  bo3_readiness_observations: 'bo3_readiness_confirmed_accounts'
};
const database = 'dota_operations_stage';
const sessionSettings = "SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle TO 'ISO, YMD'; SET LOCAL search_path TO pg_catalog, public";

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

async function fingerprint(db, table, columns, write) {
  const hash = createHash('sha256');
  let count = 0;
  for await (const batch of batches(db, table, columns)) {
    if (write) await write(batch);
    for (const body of batch) hash.update(body).update('\n');
    count += batch.length;
  }
  return {count, sha256: hash.digest('hex')};
}

export async function transfer(source, target, mode) {
  assert(['bootstrap','verify'].includes(mode));
  const writing = mode === 'bootstrap';
  await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await target.query(writing ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      for (const db of [source,target]) await db.query(sessionSettings);
      const identify = async db => (await db.query('SELECT current_database() AS name, current_user AS role')).rows[0];
      assert.notEqual((await identify(source)).name, database, 'expected PC1 source');
      const dest = await identify(target);
      assert.equal(dest.name, database, 'isolated operational destination required');
      if (writing) {
        assert.equal(dest.role, 'dota_operations_loader');
        await target.query(`LOCK TABLE ${Object.keys(selections).map(t=>'public.'+t).join(',')} IN SHARE ROW EXCLUSIVE MODE`);
        for (const t of Object.keys(selections)) {
          assert.equal((await target.query(`SELECT 1 FROM public.${t} LIMIT 1`)).rowCount, 0, 'bootstrap requires empty '+t);
        }
      }
      const tables = {};
      for (const [table,fields] of Object.entries(selections)) {
        const columns = fields.split(' ').join(',');
        const trigger = derived[table];
        if (writing && trigger) await target.query(`ALTER TABLE public.${table} DISABLE TRIGGER ${trigger}`);
        const insert = async batch => {
          // A locked placeholder satisfies the schema without copying a password verifier or session.
          const author = table === 'app_users';
          await target.query(`INSERT INTO public.${table} (${columns}${author?',password_hash':''})
            OVERRIDING SYSTEM VALUE SELECT ${columns}${author?",'!locked-operational-copy-no-login!'":''}
            FROM jsonb_populate_recordset(NULL::public.${table},$1::jsonb)`, ['['+batch.join(',')+']']);
        };
        tables[table] = await fingerprint(source,table,columns,writing ? insert : undefined);
        if (writing && trigger) await target.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`);
        assert.deepEqual(await fingerprint(target,table,columns), tables[table], 'copy mismatch in '+table);
        if (writing && fields.startsWith('id ')) {
          const {rows:[seq]} = await target.query("SELECT pg_get_serial_sequence($1,'id') AS name", ['public.'+table]);
          if (seq.name) {
            assert(/^public\.[a-z_][a-z0-9_]*$/.test(seq.name));
            const {rows:[row]} = await target.query(`SELECT (coalesce(max(id),0)+1)::text AS next FROM public.${table}`);
            assert(/^[1-9]\d*$/.test(row.next));
            await target.query(`ALTER SEQUENCE ${seq.name} RESTART WITH ${row.next}`);
          }
        }
      }
      await target.query('COMMIT');
      return tables;
    } catch (error) { await target.query('ROLLBACK'); throw error; }
  } finally { await source.query('ROLLBACK'); }
}

async function audit(target) {
  const manifest=JSON.parse(await readFile(new URL('../../docs/evidence/pc1-operational-bootstrap-r1.json',import.meta.url),'utf8'));
  assert.equal(manifest.database,database);
  assert.equal(manifest.format,'pc1-operational-bootstrap-v1');
  assert.deepEqual(Object.keys(manifest.tables).sort(),Object.keys(selections).sort());
  await target.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await target.query(sessionSettings);
    assert.equal((await target.query('SELECT current_database() AS name')).rows[0].name,database);
    for (const [table,fields] of Object.entries(selections)) {
      assert.deepEqual(await fingerprint(target,table,fields.split(' ').join(',')),manifest.tables[table], 'snapshot mismatch in '+table);
    }
    return {snapshot:manifest.format,verifiedTables:Object.keys(selections).length};
  } finally { await target.query('ROLLBACK'); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [mode,...extra] = process.argv.slice(2);
  assert(!extra.length && ['bootstrap','verify','audit'].includes(mode),'expected bootstrap, verify or audit');
  const keys=mode==='audit'?['RESEARCH_DATABASE_URL']:['DATABASE_URL','OPERATIONS_DATABASE_URL'];
  const clients = keys.map(key=>{
    const url = new URL(process.env[key]);
    assert(['localhost','127.0.0.1'].includes(url.hostname),'local connection or private SSH tunnel required');
    if (mode==='audit') url.pathname='/'+database;
    return new pg.Client({connectionString:url.href,connectionTimeoutMillis:10000});
  });
  try {
    for (const client of clients) await client.connect();
    const result=mode==='audit'?await audit(clients[0]):await transfer(...clients,mode);
    console.log(JSON.stringify(result,null,2));
  } finally { await Promise.allSettled(clients.map(client=>client.end())); }
}
