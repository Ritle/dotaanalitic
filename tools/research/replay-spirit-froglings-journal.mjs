import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {testDatabase} from '../../tests/helpers/postgres.ts';
import {sql,MatchContextRepository} from '../../packages/db/dist/index.js';
import {IngestionService} from '../../packages/ingestion/dist/index.js';
import {scheduledSeriesReadiness} from '../../packages/contracts/dist/series/forecast.js';
import {SeriesJournalSnapshotSchema} from '../../packages/contracts/dist/series/journal.js';
import {buildApp} from '../../apps/api/dist/app.js';
import {readConfig} from '../../apps/api/dist/config.js';
import {AuthService} from '../../apps/api/dist/modules/auth/service.js';
import {loadSources,fixture,sha} from './replay-spirit-froglings-sources.mjs';

const connection = new URL(process.env.REPLAY_DATABASE_URL);
assert(['localhost','127.0.0.1','[::1]'].includes(connection.hostname) && connection.pathname==='/postgres'
  && !connection.search, 'a loopback PostgreSQL maintenance URL is required');
const archive = loadSources(...process.argv.slice(2));
const {maps,observation,checked,rosters,receiptHash} = archive;
process.env.DATABASE_URL = connection.href;
const database = await testDatabase();
const {db} = database;
let app;
try {
  const login = 'archive-replay-owner', password = randomBytes(32).toString('hex');
  const {id:owner} = await new AuthService(db).provision(login,password);
  app = await buildApp(readConfig({DATABASE_URL:database.url}),{db,logger:false});
  const origin = 'http://localhost:5173';
  const auth = await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin},payload:{login,password}});
  assert.equal(auth.statusCode,200);
  const cookie = [].concat(auth.headers['set-cookie']).map(c=>c.split(';')[0]).join('; ');
  const headers = {cookie,origin,'x-csrf-token':auth.json().csrfToken};
  const url = '/api/v1/forecast-journal/series';
  async function refresh() {
    const response = await app.inject({method:'POST',url:url+'/'+fixture+'/result/refresh',headers,payload:{}});
    assert.equal(response.statusCode,200,response.body);
    return response.json();
  }

  // Today's unavailable test row carries the original pre-start schedule. It
  // makes the result route addressable without issuing or backdating a forecast.
  const m = observation.match;
  const [teamA,teamB] = m.opponents.map(t=>({...t,catalogueBindingId:null,roleTemplateId:null}));
  const snapshot = SeriesJournalSnapshotSchema.parse({...scheduledSeriesReadiness(observation,new Date().toISOString(),[]),
    leagueId:m.league.providerLeagueId,editionId:m.eventSeries.providerEventSeriesId,tournamentId:m.tournament.providerTournamentId,teamA,teamB});
  const bytes = JSON.stringify(snapshot);
  await sql`INSERT INTO series_journal_revisions(owner_user_id,provider_match_id,revision,snapshot_text,snapshot_sha256)
    VALUES (${owner},${fixture},1,${bytes},${sha(bytes)})`.execute(db);
  await sql`INSERT INTO journal_provider_result_receipts(provider_match_id,observation_text,observation_sha256,terminal,recorded_at)
    VALUES (${fixture},${archive.receiptText},${receiptHash},${archive.terminal},${archive.recordedAt})`.execute(db);
  const initial = await refresh();
  assert.equal(initial.state,'provider');
  assert.equal(initial.reason,'SCOPE_MAPPING_MISSING');
  assert.deepEqual([initial.scoreA,initial.scoreB],[0,2]);

  const importer = new IngestionService(db,{
    getHeroes:async()=>archive.heroes,getLeagues:async()=>archive.leagues,
    getMatchSource:async id=>maps.find(m=>m.id===id)
  });
  const league = archive.leagues.data.find(l=>l.leagueid==='20486');
  assert.equal(league?.tier,'professional');
  const {rows:[l]} = await sql`INSERT INTO leagues(opendota_league_id,name,tier) VALUES (${league.leagueid},${league.name},${league.tier}) RETURNING id`.execute(db);
  const teamIds = [];
  const decisions = [];
  for (const [index,side] of ['dire','radiant'].entries()) {
    const team = maps[0].map[side+'_team'], roster = rosters[index];
    const {rows:[t]} = await sql`INSERT INTO teams(opendota_team_id,name) VALUES (${team.team_id},${team.name}) RETURNING id`.execute(db);
    teamIds.push(t.id);
    const {rows:[d]} = await sql`INSERT INTO tournament_history_organizations(owner_user_id,panda_team_id,opendota_team_id,
      tournament_id,roster_sha256,match_ids) VALUES (${owner},${roster.id},${team.team_id},${snapshot.tournamentId},
      ${roster.rosterSha},${maps.map(m=>m.id)}::bigint[]) RETURNING decision_id`.execute(db);
    decisions.push(d.decision_id);
  }
  const nativeId = String(maps[0].map.series_id);
  await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of)
    VALUES (${l.id},${teamIds[0]},${teamIds[1]},'opendota',${nativeId},3)`.execute(db);
  const member = {seriesId:nativeId,fixtureId:fixture,bestOf:3,startedAt:checked.startedAt,endedAt:checked.endedAt};
  // This retrospective direct review covers only this fixture. The original
  // roster decisions, team sides and unique game intervals were checked above.
  const reviewSha = sha(JSON.stringify([receiptHash,...rosters.map(r=>r.rosterSha),...maps.map(m=>m.source.payloadSha256)]));
  await sql`INSERT INTO bo3_pair_reviews(owner_user_id,panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high,
    low_org_decision,high_org_decision,opendota_league_id,revision,covered_from,covered_until,complete,members,source_ref,source_sha256,fetched_at)
    VALUES (${owner},${snapshot.leagueId},${snapshot.editionId},${snapshot.tournamentId},${teamA.providerTeamId},${teamB.providerTeamId},
    ${decisions[0]},${decisions[1]},${league.leagueid},1,${checked.startedAt},${checked.endedAt},false,${JSON.stringify([member])}::jsonb,
    'archive:spirit-froglings:rosters-and-game-intervals',${reviewSha},${maps[1].source.fetchedAt})`.execute(db);

  const context = new MatchContextRepository(db);
  const imports = [];
  for (const map of maps) {
    const imported = await importer.ingest(map.id);
    assert(['partial','accepted'].includes(imported.status),imported.status);
    await sql`UPDATE matches SET map_number=${map.position} WHERE id=${map.id}`.execute(db);
    await context.append({matchId:map.id,fact:{field:'map_number',value:map.position},eventAt:null,knownAt:null,
      fetchedAt:map.source.fetchedAt,availability:'retrospective_fact',earliestStage:'post_match',
      provider:'pandascore-opendota',providerRecordId:map.gameId,evidenceRef:'sha256:'+reviewSha,
      adapterVersion:'archived-game-interval-v1',reviewState:'accepted'});
    imports.push(imported.receiptId);
    if(map.position===1) {
      const partial = await refresh();
      assert.equal(partial.state,'provider');
      assert.equal(partial.reason,'SERIES_MAP_MISSING');
      assert.equal(partial.mapNumber,2);
    }
  }
  const result = await refresh();
  assert.equal(result.state,'verified',JSON.stringify(result));
  assert.equal(result.bindingBasis,'direct');
  assert.equal(result.seriesId,nativeId);
  assert.deepEqual([result.scoreA,result.scoreB],[0,2]);
  assert.deepEqual(result.maps,maps.map((m,i)=>({providerGameId:m.gameId,matchId:m.id,outcomeReceiptId:imports[i]})));
  assert.deepEqual(await refresh(),result);
  const feed = await app.inject({url,headers:{cookie}});
  assert.equal(feed.statusCode,200);
  const {items} = feed.json();
  assert.equal(items.length,1);
  assert.deepEqual(items[0].snapshot,snapshot);
  assert.deepEqual(items[0].result,result);
  assert.equal(items[0].countsInMetrics,false);
  const history = await app.inject({url:url+'/'+fixture+'/result/history',headers:{cookie}});
  assert.equal(history.statusCode,200);
  const checks = history.json().items;
  assert.deepEqual(checks.map(check=>check.revision),[3,2,1]);
  assert.deepEqual(checks[0].result,result);
  assert.equal(checks[1].result.mapNumber,2);
  assert.deepEqual(checks[2].result,initial);
  const {rows:[counts]} = await sql`SELECT (SELECT count(*)::int FROM training_dataset_maps) training,
    (SELECT count(*)::int FROM v1_schedule_result_bindings) first_map_bindings,
    (SELECT count(*)::int FROM journal_provider_result_receipts) result_receipts`.execute(db);
  assert.deepEqual(counts,{training:0,first_map_bindings:0,result_receipts:1});
  console.log(JSON.stringify({fixture,seriesId:nativeId,reviewSha,receiptHash,score:[result.scoreA,result.scoreB],
    maps:result.maps,countsInMetrics:false,counts},null,2));
} finally {
  try { await app?.close(); } finally { await database.close(); }
}
