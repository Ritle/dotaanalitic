import {randomUUID} from 'node:crypto';
import {afterAll, beforeAll, expect, test} from 'vitest';
import {sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {readBo3SeriesSelection, selectBo3InSnapshot} from '../src/modules/scenarios/bo3-series-evidence.js';

let database: Awaited<ReturnType<typeof testDatabase>>;
let owner: string;
const target = {providerMatchId: '901', leagueId: '80', editionId: '81', tournamentId: '82',
  teamA: {providerTeamId: '42'}, teamB: {providerTeamId: '41'}};
const time = (hour: number) => new Date(Date.UTC(2024, 0, 10, hour)).toISOString();
const first = {seriesId: '9007199254740993', bestOf: 3, startedAt: time(9), endedAt: time(11), fixtureId: null};
const second = {...first, seriesId: '9007199254740994', startedAt: time(14), endedAt: time(16)};
const period = {startedAt: time(9), endedAt: time(11)};
const read = (request = target, user = owner) => readBo3SeriesSelection(database.db, user, request, period);
let decisions: string[];
async function review(revision: number, complete: boolean, members: unknown[], tournament = '82') {
  await sql`INSERT INTO bo3_pair_reviews(owner_user_id,panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high,
    low_org_decision,high_org_decision,opendota_league_id,revision,covered_from,covered_until,complete,members,source_ref,source_sha256,fetched_at)
    VALUES (${owner},80,81,${tournament},41,42,${decisions[0]},${decisions[1]},700,${revision},${time(0)},${time(23)},
      ${complete},${JSON.stringify(members)}::jsonb,'synthetic:review',repeat('a',64),${time(23)})`.execute(database.db);
}
async function importSeries(id: string) {
  await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of)
    VALUES (70,12,11,'opendota',${id},3)`.execute(database.db);
}
beforeAll(async () => {
  database = await testDatabase();
  const {db} = database;
  owner = (await sql<{id: string}>`INSERT INTO app_users(login,password_hash)
    VALUES ('synthetic-bo3-reader',repeat('x',40)) RETURNING id`.execute(db)).rows[0]!.id;
  await sql`INSERT INTO teams(id,opendota_team_id,name) VALUES (11,31,'A'),(12,32,'B')`.execute(db);
  await sql`INSERT INTO leagues(id,opendota_league_id,name) VALUES (70,700,'synthetic league')`.execute(db);
  decisions = (await sql<{decision_id: string; panda_team_id: string}>`INSERT INTO tournament_history_organizations
    (owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
    VALUES (${owner},41,31,82,repeat('b',64),ARRAY[5,6]),(${owner},42,32,82,repeat('c',64),ARRAY[7,8])
    RETURNING decision_id,panda_team_id::text`.execute(db)).rows.sort((a,b) => a.panda_team_id.localeCompare(b.panda_team_id)).map(r => r.decision_id);
}, 30000);
afterAll(async () => {await database?.close();}, 30000);

test('one stage-specific and one global decision bind the correct sides and cannot be copied to another stage', async () => {
  const {db}=database;
  const mixed={...target,providerMatchId:'903',teamA:{providerTeamId:'52'},teamB:{providerTeamId:'51'}};
  const {rows:[global]}=await sql<{decision_id:string}>`INSERT INTO tournament_history_organizations
    (owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
    VALUES (${owner},52,32,99,repeat('c',64),ARRAY[7,8]) RETURNING decision_id`.execute(db);
  const stage=randomUUID();
  await sql`INSERT INTO stage_history_organizations
    (decision_id,owner_user_id,tournament_id,panda_team_id,opendota_team_id,league_id,match_ids,evidence_sha256,reviewed_at,roster_sha256)
    VALUES (${stage},${owner},82,51,31,700,ARRAY[5],repeat('d',64),now(),repeat('b',64))`.execute(db);
  const anchor={seriesId:'7001',firstMapId:'5001',leagueId:'70',teamAId:'12',teamBId:'11'};
  const anchored=(testAnchor:typeof anchor)=>db.transaction().execute(tx=>selectBo3InSnapshot(tx,owner,mixed,period,testAnchor));
  expect(await anchored(anchor)).toMatchObject({status:'selected',basis:'first_map'});
  expect(await anchored({...anchor,teamBId:'12'})).toMatchObject({reason:'TEAM_MAPPING_CONFLICT'});
  const insert=(tournament:string)=>sql`INSERT INTO bo3_pair_reviews(owner_user_id,panda_league_id,edition_id,tournament_id,
    panda_team_low,panda_team_high,low_stage_decision,high_org_decision,opendota_league_id,revision,
    covered_from,covered_until,complete,members,source_ref,source_sha256,fetched_at)
    VALUES (${owner},80,81,${tournament},51,52,${stage},${global!.decision_id},700,1,${time(0)},${time(23)},false,'[]',
    'synthetic:mixed',repeat('b',64),${time(23)})`.execute(db);
  await expect(insert('83')).rejects.toMatchObject({code:'23503'});
  await insert('82');
  expect(await anchored(anchor)).toMatchObject({status:'selected',teamAId:'12',teamBId:'11'});
});

test('two fixtures of one pair: partial import, complete inventory, correction and owner isolation', async () => {
  await importSeries(first.seriesId);
  expect(await read()).toMatchObject({reason: 'SCOPE_MAPPING_MISSING'});
  await review(1, false, [first]);
  expect(await read()).toMatchObject({reason: 'SEARCH_INCOMPLETE'});
  await review(2, true, [first, second]);
  expect(await read()).toMatchObject({reason: 'SEARCH_INCOMPLETE'});
  await importSeries(second.seriesId);
  expect(await read()).toMatchObject({status: 'selected', seriesId: first.seriesId, basis: 'inventory'});
  expect(await read({...target, teamA: target.teamB, teamB: target.teamA})).toMatchObject({seriesId: first.seriesId});
  await sql`UPDATE leagues SET opendota_league_id=999 WHERE id=70`.execute(database.db);
  expect(await read()).toMatchObject({reason: 'SCOPE_MAPPING_MISSING'});
  await sql`UPDATE leagues SET opendota_league_id=700 WHERE id=70`.execute(database.db);
  expect(await readBo3SeriesSelection(database.db, owner, {...target, providerMatchId: '902'},
    {startedAt: time(14), endedAt: time(16)})).toMatchObject({seriesId: second.seriesId});
  expect(await read(target, randomUUID())).toMatchObject({reason: 'SCOPE_MAPPING_MISSING'});
  await review(3, true, [first, {...second, startedAt: null, endedAt: null}]);
  expect(await read()).toMatchObject({reason: 'AMBIGUOUS_SERIES'});
  await review(4, false, [{...first, fixtureId: '901'}, second]);
  expect(await read()).toMatchObject({basis: 'direct', seriesId: first.seriesId});
  await review(1, false, [{...first, fixtureId: '903'}], '83');
  expect(await read()).toMatchObject({reason: 'BINDING_CONFLICT'});
  await review(2, false, [first], '83');
  expect(await read()).toMatchObject({reason: 'BINDING_CONFLICT'});
  await review(3, false, [], '83');
  expect(await read()).toMatchObject({basis: 'direct'});
  await review(5, true, [first, second, first]);
  expect(await read()).toMatchObject({reason: 'REVIEW_INVALID'});
  await review(6, true, [first, second]);
  await expect(review(8, true, [first, second])).rejects.toThrow();
  await expect(review(6, false, [])).rejects.toThrow();
  expect(await read()).toMatchObject({seriesId: first.seriesId});
  await review(7, true, [{...first, endedAt: time(25)}, second]);
  expect(await read()).toMatchObject({reason: 'REVIEW_INVALID'});
  await review(8, true, [first, second]);
  await importSeries('400');
  expect(await read()).toMatchObject({reason: 'SEARCH_INCOMPLETE'});
  await sql`UPDATE tournament_history_organizations SET revoked_at=now() WHERE decision_id=${decisions[0]}`.execute(database.db);
  expect(await read()).toMatchObject({reason: 'TEAM_MAPPING_MISSING'});
  await expect(sql`DELETE FROM bo3_pair_reviews`.execute(database.db)).rejects.toThrow();
});
