import {randomBytes} from 'node:crypto';
import {beforeEach,afterEach,expect,test} from 'vitest';
import type {FastifyInstance} from 'fastify';
import {CompareReportSchema,ProMapReportSchema} from '@dota/contracts';
import {MatchContextRepository,sql} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {seedCompare,compareInput} from '../../../tests/helpers/compare.js';
import {catalogPlayerId,catalogTeamId} from '../../../tests/helpers/catalog.js';
import {buildApp} from '../src/app.js';import {readConfig} from '../src/config.js';import {AuthService} from '../src/modules/auth/service.js';
let database:Awaited<ReturnType<typeof testDatabase>>,app:FastifyInstance,cookie:string,csrf:string;
const url='/api/v1/teams/compare';
beforeEach(async()=>{
  database=await testDatabase();await seedCompare(database.db);const password=randomBytes(24).toString('base64url');
  await new AuthService(database.db).provision('synthetic-compare',password);app=await buildApp(readConfig({DATABASE_URL:database.url}),{db:database.db,logger:false});
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},payload:{login:'synthetic-compare',password}});
  const cookies=login.headers['set-cookie'];cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');csrf=login.json().csrfToken;
},30000);
afterEach(async()=>{await app?.close();await database?.close();},30000);
const post=(payload:unknown=compareInput())=>app.inject({method:'POST',url,headers:{cookie,origin:'http://localhost:5173','x-csrf-token':csrf},payload});
test('owner can group verified local accounts for descriptive lineup history, then revoke the decision',async()=>{
  const q=compareInput(),primary=q.lineupA[0]!.playerId,additional=String(BigInt(catalogPlayerId)+10n);
  const endpoint=(id:string)=>`/api/v1/players/${id}/comparison-accounts`;
  const headers={cookie,origin:'http://localhost:5173','x-csrf-token':csrf};
  const write=(id:string,payload:unknown)=>app.inject({method:'POST',url:endpoint(id),headers,payload});
  const sourceUrl='https://example.org/synthetic-account-roster';
  await sql`UPDATE players SET opendota_account_id=1010 WHERE id=${additional}`.execute(database.db);
  await sql`UPDATE match_players SET source_account_id=1010 WHERE match_id=8002 AND source_account_id=1000`.execute(database.db);
  const survey=async()=>CompareReportSchema.parse((await post({...q,cutoffAt:undefined})).json());
  expect((await survey()).teamA.cohesion.actual.exactFive.nRaw).toBe(1);
  expect((await write(primary,{accountId:'1001',sourceUrl})).statusCode).toBe(409); // both played map 8001
  expect((await write(primary,{accountId:'999999',sourceUrl})).statusCode).toBe(409);
  expect((await write(primary,{accountId:'1010',sourceUrl:'javascript:void(0)'})).statusCode).toBe(400);
  const add=()=>write(primary,{accountId:'1010',sourceUrl});
  const decisions=await Promise.all([add(),add()]);
  for(const response of decisions)expect(response.statusCode).toBe(200);
  const links=decisions[0]!.json().links;
  expect(links).toHaveLength(1);expect(decisions[1]!.json().links).toEqual(links);
  const read=await app.inject({url:endpoint(additional),headers:{cookie}});
  expect(read.json().primary.id).toBe(primary);
  const linked=await survey();
  expect(linked.teamA.cohesion.actual.exactFive.nRaw).toBe(2);expect(linked.h2h.selectedFives.nRaw).toBe(2);
  expect(linked.accountLinks?.[0]?.sourceUrl).toBe(sourceUrl);
  const earlier=CompareReportSchema.parse((await post(q)).json());expect(earlier.teamA.cohesion.actual.exactFive.nRaw).toBe(1);
  q.lineupA[0]!.playerId=additional;expect((await survey()).teamA.cohesion.actual.exactFive.nRaw).toBe(2);
  const duplicate={...q,cutoffAt:undefined,lineupB:q.lineupB.map((p,i)=>i===0?{...p,playerId:primary}:p)};
  expect((await post(duplicate)).statusCode).toBe(400);
  expect((await write(primary,{revokeId:links[0].id})).statusCode).toBe(200);
  expect((await survey()).teamA.cohesion.actual.exactFive.nRaw).toBe(1);
  expect(CompareReportSchema.parse((await post({...q,cutoffAt:linked.cutoffAt})).json()).h2h.selectedFives.nRaw).toBe(2);
},30000);
test('owner/CSRF/no-store guard read-only comparison; raw H2H and historically rated opponents have separate evidence',async()=>{
  expect((await app.inject({method:'POST',url,payload:compareInput()})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url,headers:{cookie,origin:'http://localhost:5173'},payload:compareInput()})).statusCode).toBe(403);
  const response=await post();expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');const r=CompareReportSchema.parse(response.json());
  expect(r.teamA.organization).toMatchObject({nRaw:2,wins:1,winRate:0.5});expect(r.h2h.selectedFives.nRaw).toBe(2);expect(r.teamA.currentPatch?.nRaw).toBe(2);
  expect(r.teamA.strength.status).not.toBe('unavailable');if(r.teamA.strength.status!=='unavailable')expect(r.teamA.strength.summary).toMatchObject({ratedMaps:2,meanOpponentRatingBefore:1492});
  expect(r.teamAWinProbability).toBeNull();expect(r.h2h.maps.map(m=>m.teamASide)).toEqual(['dire','radiant']);
});
test('same organizations, duplicate cross-side players, malformed IDs, unknown players and future cutoff reject without precision loss',async()=>{
  const q=compareInput();for(const payload of [{...q,teamBId:q.teamAId},{...q,teamAId:'1e3'},{...q,cutoffAt:'2999-01-01T00:00:00.000Z'},
    {...q,lineupB:q.lineupA},{...q,lineupA:q.lineupA.map((p,i)=>i===4?{...p,playerId:'999999999'}:p)},{...q,teamAWinProbability:0.5}])expect((await post(payload)).statusCode).toBe(400);
  expect((await post({...q,teamBId:'999999999'})).statusCode).toBe(404);
});
test('descriptive team history completes a missing side from reviewed evidence without rewriting the map',async()=>{
  const q=compareInput(),matchId='8001';
  const ctx=new MatchContextRepository(database.db);
  const pair={radiantTeamId:q.teamAId,direTeamId:q.teamBId};
  const observe=(value:typeof pair,reviewState:'accepted'|'unverified',fetchedAt='2024-01-03T00:00:00.000Z')=>ctx.append({
    matchId,fact:{field:'teams',value},eventAt:null,knownAt:null,fetchedAt,reviewState,
    provider:'synthetic',providerRecordId:null,evidenceRef:'synthetic:reviewed-team-sides',
    adapterVersion:'test-v1',availability:'retrospective_fact',earliestStage:'post_match'});
  const card=async(id:string)=>ProMapReportSchema.parse((await app.inject({
    url:`/api/v1/teams/${id}/matches?fromAt=${q.fromAt}&cutoffAt=${q.cutoffAt}`,headers:{cookie}})).json());
  const h2h=async()=>CompareReportSchema.parse((await post(q)).json()).h2h.maps.map(map=>map.matchId);
  await sql`UPDATE matches SET dire_team_id=NULL WHERE id=${matchId}`.execute(database.db);
  await observe(pair,'unverified');
  await observe(pair,'accepted','2999-01-01T00:00:00.000Z');
  expect((await card(q.teamBId)).maps.map(map=>map.matchId)).toEqual(['8002']);
  expect(await h2h()).toEqual(['8002']);

  await observe(pair,'accepted');
  expect((await card(q.teamBId)).maps.find(map=>map.matchId===matchId)?.opponentId).toBe(q.teamAId);
  expect((await card(q.teamAId)).maps.find(map=>map.matchId===matchId)?.opponentId).toBe(q.teamBId);
  expect(await h2h()).toEqual(['8002',matchId]);
  expect((await sql`SELECT radiant_team_id,dire_team_id FROM matches WHERE id=${matchId}`.execute(database.db)).rows)
    .toEqual([{radiant_team_id:q.teamAId,dire_team_id:null}]);

  await observe({radiantTeamId:q.teamBId,direTeamId:q.teamAId},'accepted');
  expect((await card(q.teamBId)).maps.map(map=>map.matchId)).toEqual(['8002']);
  expect(await h2h()).toEqual(['8002']);

  await sql`UPDATE matches SET dire_team_id=${q.teamBId} WHERE id=${matchId}`.execute(database.db);
  expect((await card(q.teamBId)).maps.find(map=>map.matchId===matchId)?.opponentId).toBe(q.teamAId);
  expect(await h2h()).toEqual(['8002',matchId]);
},30000);
test('replacement does not inherit old organization wins; unresolved manual five is unknown rather than zero',async()=>{
  const q=compareInput();q.lineupA[4]!.playerId=String(BigInt(catalogPlayerId)+10n);q.lineupA[4]!.isStandin=true;
  const r=CompareReportSchema.parse((await post(q)).json());expect(r.teamA.organization.nRaw).toBe(2);expect(r.teamA.selectedFiveOrganization).toMatchObject({nRaw:0,winRate:null});
  const unknown={...q,lineupA:q.lineupA.map(p=>({...p,playerId:null}))};expect(CompareReportSchema.parse((await post(unknown)).json()).h2h.selectedFives.nRaw).toBeNull();
});
test('cross-org history follows accounts without trusting cached IDs; organization H2H stays tag-scoped',async()=>{
  await sql`UPDATE matches SET radiant_team_id=9007199254740995 WHERE id=8001`.execute(database.db);
  await sql`UPDATE match_players SET player_id=NULL`.execute(database.db);
  const r=CompareReportSchema.parse((await post()).json());expect(r.teamA.organization.nRaw).toBe(1);expect(r.teamA.cohesion.actual.exactFive.nRaw).toBe(2);
  expect(r.h2h.organizations).toMatchObject({nRaw:1,wins:0});
});
test('SQL strict start/completion preserves microsecond cutoff; unknown target patch does not hide raw cohort',async()=>{
  const q=compareInput(),at='2024-01-02T12:30:00.000Z';
  await sql`UPDATE matches SET started_at='2024-01-02T12:00:00.000001Z' WHERE id=8002`.execute(database.db);
  const r=CompareReportSchema.parse((await post({...q,cutoffAt:at})).json());expect(r.h2h.organizations.nRaw).toBe(1);
  const unknown=CompareReportSchema.parse((await post({...q,cutoffAt:'2025-01-01T00:00:00.000Z'})).json());expect(unknown.currentPatchId).toBeNull();expect(unknown.teamA.currentPatch).toBeNull();expect(unknown.teamA.organization.nRaw).toBe(2);
});
test('uses confirmed organization history at the cutoff while keeping lineup samples separate',async()=>{
  const q=compareInput(),aliasId='9201',pandaId='7201';
  await sql`UPDATE teams SET opendota_team_id=6201 WHERE id=${q.teamAId}`.execute(database.db);
  await sql`INSERT INTO teams(id,name) VALUES(${aliasId},(SELECT name FROM teams WHERE id=${q.teamAId}))`.execute(database.db);
  await sql`INSERT INTO provider_team_catalogue(provider,external_team_id,team_id,source,recorded_at)
    VALUES('pandascore',${pandaId},${aliasId},'{}','2023-12-30')`.execute(database.db);
  const input={...q,teamAId:aliasId};
  const read=async(request=input)=>CompareReportSchema.parse((await post(request)).json());
  const unlinked=await read();
  expect(unlinked.teamA.closedQualifierMaps).toBeNull();
  expect(unlinked.teamA.organization.nRaw).toBe(0);
  expect(unlinked.teamA.historyOrganization).toBeUndefined();
  const decision=(await sql<{decision_id:string}>`INSERT INTO tournament_history_organizations
      (owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids,confirmed_at)
    SELECT id,${pandaId},6201,1,${'a'.repeat(64)},ARRAY[8001,8002]::bigint[],'2024-01-02T23:00:00Z' FROM app_users
    RETURNING decision_id`.execute(database.db)).rows[0]!;
  const early=await read({...input,cutoffAt:'2024-01-02T22:59:59.999Z'});
  expect(early.teamA.organization.nRaw).toBe(0);
  const linked=await read();
  expect(linked.teamA.closedQualifierMaps).toEqual([]);
  expect(linked.input.teamAId).toBe(aliasId);
  expect(linked.teamA.organizationId).toBe(aliasId);
  expect(linked.teamA.historyOrganization).toMatchObject({
    teamId:q.teamAId,externalTeamId:'6201',decisionId:decision.decision_id,confirmedAt:'2024-01-02T23:00:00.000Z'
  });
  expect(linked.teamA.organization).toMatchObject({nRaw:2,wins:1});
  expect(linked.h2h.organizations.nRaw).toBe(2);
  expect(linked.h2h.maps.map(map=>map.teamASide)).toEqual(['dire','radiant']);
  expect(linked.teamA.cohesion.actual.exactFive).toEqual(unlinked.teamA.cohesion.actual.exactFive);

  await sql`INSERT INTO teams(opendota_team_id,name) VALUES(6301,'Synthetic stage organization')`.execute(database.db);
  await sql`INSERT INTO stage_history_organizations(decision_id,owner_user_id,tournament_id,panda_team_id,opendota_team_id,
   league_id,match_ids,evidence_sha256,reviewed_at,roster_sha256,confirmed_at,revoked_at)
   SELECT gen_random_uuid(),id,12,${pandaId},6301,14,ARRAY[8001],${'d'.repeat(64)},'2024-01-02',
    ${'e'.repeat(64)},'2024-01-02 23:30Z','2024-01-05' FROM app_users`.execute(database.db);
  const stage={tournamentId:'12',providerTeamAId:String(pandaId),providerTeamBId:'7202'};
  const organizationAt=async(context:typeof stage,cutoffAt:string)=>
    CompareReportSchema.parse((await post({...input,stage:context,cutoffAt})).json()).teamA.historyOrganization?.externalTeamId;
  expect(await organizationAt(stage,'2024-01-03T00:00:00.000Z')).toBe('6301');
  expect(await organizationAt({...stage,tournamentId:'13'},'2024-01-03T00:00:00.000Z')).toBe('6201');
  expect(await organizationAt({...stage,providerTeamAId:'123'},'2024-01-03T00:00:00.000Z')).toBe('6201');
  expect(await organizationAt(stage,'2024-01-02T23:29:59.999Z')).toBe('6201');
  expect(await organizationAt(stage,'2024-01-05T00:00:00.000Z')).toBe('6201');

  await sql`UPDATE teams SET opendota_team_id=6202 WHERE id=${q.teamBId}`.execute(database.db);
  await sql`INSERT INTO teams(id,name) VALUES(9202,'Synthetic second alias')`.execute(database.db);
  await sql`INSERT INTO provider_team_catalogue(provider,external_team_id,team_id,source,recorded_at)
    VALUES('pandascore',7202,9202,'{}','2023-12-30')`.execute(database.db);
  await sql`INSERT INTO tournament_history_organizations
      (owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids,confirmed_at)
    SELECT id,7202,6202,1,${'b'.repeat(64)},ARRAY[8001,8002]::bigint[],'2024-01-02T23:00:00Z' FROM app_users`.execute(database.db);
  const both=await read({...input,teamBId:'9202'});
  expect(both.teamB.historyOrganization?.teamId).toBe(q.teamBId);
  expect(both.h2h).toEqual(linked.h2h);

  const changed=await read({...input,lineupA:input.lineupA.map((p,i)=>i===4?{...p,playerId:String(BigInt(catalogPlayerId)+10n),isStandin:true}:p)});
  expect(changed.teamA.organization.nRaw).toBe(2);
  expect(changed.teamA.selectedFiveOrganization).toMatchObject({nRaw:0,winRate:null});
  expect(changed.teamA.cohesion.actual.exactFive.nRaw).toBe(0);
  expect((await post({...input,teamBId:q.teamAId})).statusCode).toBe(400);
  await sql`UPDATE tournament_history_organizations SET revoked_at=now() WHERE decision_id=${decision.decision_id}`.execute(database.db);
  expect((await read()).teamA).toMatchObject({organization:{nRaw:0}});
  expect((await read()).teamA.historyOrganization).toBeUndefined();
});

test('global warmup overflow withholds strength independently of bounded raw display cohort',async()=>{
  await sql`INSERT INTO matches(id,started_at,is_pro) SELECT 100000+x,'2023-01-01'::timestamptz,false FROM generate_series(1,5001) x`.execute(database.db);
  const r=CompareReportSchema.parse((await post()).json());expect(r.teamA.organization.nRaw).toBe(2);expect(r.teamA.strength.status).toBe('unavailable');expect(r.teamB.strength.status).toBe('unavailable');
});
test('display window over 5000 candidates never returns truncated plausible statistics',async()=>{
  await sql`INSERT INTO matches(id,started_at,is_pro,radiant_team_id) SELECT 100000+x,'2024-01-01T00:00:00Z'::timestamptz,false,${catalogTeamId} FROM generate_series(1,5001) x`.execute(database.db);
  expect((await post()).json()).toMatchObject({status:'unavailable',reason:'WINDOW_TOO_LARGE'});
});
