import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase, sql} from '../../packages/db/dist/index.js';
import {HeroesSchema, IngestionService, LeaguesSchema, parseSource} from '../../packages/ingestion/dist/index.js';
import {sha} from './exposure-ledger-core.mjs';
import {REPLAY_ADAPTER} from './post-draft-history-replay.mjs';

// Scope checked against the shared BO3 exposure register before retrieving results.
const pilotSha = '33403b8a97689af19b58b6c6fb48679c03142a937592148cb7061a864a0cbee1';

export async function restorePlayerMaps(db, bytes, mode) {
  assert(['check', 'apply'].includes(mode));
  assert.equal(sha(bytes), pilotSha, 'unregistered_map_package');
  const pack = JSON.parse(bytes);
  assert.equal(pack.format, 'shared-pro-map-history-v1');
  const references = {
    getHeroes: () => ({source:pack.heroes.source, data:HeroesSchema.parse(pack.heroes.data)}),
    getLeagues: () => ({source:pack.leagues.source, data:LeaguesSchema.parse(pack.leagues.data)})
  };
  const maps = new Map(pack.maps.map(row => {
    const rawBody = JSON.stringify(row.projection);
    const observation = {rawBody, data:row.projection, source:{
      ...row.source, adapterVersion:REPLAY_ADAPTER, payloadSha256:sha(rawBody), attempts:0
    }};
    const {match, issues} = parseSource(observation, row.id);
    assert.deepEqual(issues, []);
    assert(match);
    return [row.id, {match, observation}];
  }));
  assert.equal(maps.size, 24);
  // Roll back the complete preflight including receipts, newly discovered teams and references.
  const rollback = new Error('check_complete');
  const result = {mode, imported:0, existing:0, slots:0, canonicalLinks:0, linkedSeriesMaps:0};
  try {
    await db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const importer = new IngestionService(tx, {...references, getMatchSource:id => maps.get(id).observation});
      for (const [id, {match, observation}] of maps) {
        const existing = await sql`SELECT id FROM matches WHERE id=${id} FOR UPDATE`.execute(tx);
        if (existing.rows.length) {
          result.existing++;
        } else {
          const first = await importer.ingest(id);
          assert.equal(first.status, 'accepted', 'incomplete_map_' + id);
          const repeat = await importer.ingest(id);
          assert.deepEqual(repeat, {...first, duplicate:true}, 'replay_changed_' + id);
          result.imported++;
        }
        const {rows:[map]} = await sql`SELECT m.is_pro, m.ingest_state, m.started_at,
          m.radiant_win, m.duration_seconds, m.radiant_score, m.dire_score, l.opendota_league_id AS league,
          a.opendota_team_id AS radiant, b.opendota_team_id AS dire, s.provider_series_id AS series
          FROM matches m LEFT JOIN leagues l ON l.id=m.league_id LEFT JOIN teams a ON a.id=m.radiant_team_id
          LEFT JOIN teams b ON b.id=m.dire_team_id LEFT JOIN series s ON s.id=m.series_id
          WHERE m.id=${id}`.execute(tx);
        assert.deepEqual([map.is_pro, map.ingest_state, map.started_at.getTime(), map.duration_seconds,
          map.radiant_win, map.radiant_score, map.dire_score, map.league, map.radiant, map.dire],
        [true, 'accepted', match.start_time*1000, match.duration, match.radiant_win, match.radiant_score,
          match.dire_score, match.leagueid, match.radiant_team_id, match.dire_team_id], 'map_conflict_' + id);
        if (map.series !== null) {
          assert.equal(map.series, match.series_id, 'series_conflict_' + id);
          result.linkedSeriesMaps++;
        }
        const {rows:players} = await sql`SELECT player_slot, source_account_id, hero_id, player_id,
          kills, deaths, assists, gpm, xpm FROM match_players WHERE match_id=${id} ORDER BY player_slot`.execute(tx);
        const expected = [...match.players].sort((a,b) => a.player_slot-b.player_slot);
        assert.deepEqual(players.map(p => [p.player_slot,p.source_account_id,p.hero_id,p.kills,p.deaths,p.assists,p.gpm,p.xpm]),
          expected.map(p => [p.player_slot,p.account_id,p.hero_id,p.kills,p.deaths,p.assists,p.gold_per_min,p.xp_per_min]),
          'player_conflict_' + id);
        const draft = await sql`SELECT 1 FROM match_draft_source_observations WHERE match_id=${id}
          AND raw_picks_bans=${JSON.stringify(observation.data.picks_bans)}::jsonb LIMIT 1`.execute(tx);
        assert.equal(draft.rows.length, 1, 'draft_conflict_' + id);
        result.slots += players.length;
        result.canonicalLinks += players.filter(p => p.player_id !== null).length;
      }
      if (mode === 'check') throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, file, ...extra] = process.argv.slice(2);
  assert(file && !extra.length && ['check','apply'].includes(mode), 'Expected check|apply PACKAGE.json');
  const url = new URL(process.env.DATABASE_URL);
  assert(['localhost','127.0.0.1','[::1]'].includes(url.hostname), 'local_application_database_required');
  assert(url.port !== '55433', 'registry_tunnel_is_not_an_application_database');
  const db = createDatabase(url.toString());
  try { console.log(JSON.stringify(await restorePlayerMaps(db, await readFile(file), mode))); }
  finally { await db.destroy(); }
}
