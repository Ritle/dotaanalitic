import {beforeAll,afterAll,test,expect} from 'vitest';
import {sql,IdentityRepository} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {readDescriptivePractice} from '../src/modules/upcoming/descriptive-practice.js';
import {buildApp} from '../src/app.js';
import {readConfig} from '../src/config.js';
import {AuthService} from '../src/modules/auth/service.js';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {publishTargetSchedule,syntheticTargetMatch} from '../../../tests/helpers/schedule-target.js';
let local:Awaited<ReturnType<typeof testDatabase>>,archive:Awaited<ReturnType<typeof testDatabase>>;
const lineups={teamA:['1','2','3','4','5'],teamB:['6','7','8','9','10']};
const from='2026-12-01T00:00:00.000Z',at='2026-12-20T00:00:00.000Z';
beforeAll(async()=>{
 local=await testDatabase();archive=await testDatabase();
 for(let i=1;i<=10;i++){
  await sql`INSERT INTO players(id,nickname) VALUES(${i},'Synthetic descriptive')`.execute(local.db);
  await new IdentityRepository(local.db).appendAccountEvidence({playerId:String(i),externalAccountId:String(1000+i),provider:'opendota',status:'verified',eventAt:from,knownAt:from,fetchedAt:from,source:'synthetic',evidenceRef:'synthetic:descriptive-'+i});
  await sql`INSERT INTO heroes(id,internal_name,localized_name) VALUES(${i},${'synthetic_'+i},'Synthetic')`.execute(archive.db);
 }
 // Complete, duplicate, public, future, incomplete, conflicting,
 // late receipt, unverified receipt, before window, unfinished.
 for(let id=1;id<=10;id++){
  const started=id===4?at:id===9?'2026-11-30T00:00:00.000Z':id===10?'2026-12-19T23:59:30.000Z':'2026-12-10T00:00:00.000Z';
  await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro,ingest_state)
   VALUES(${id},${started},60,true,${id!==3},${id===6?'conflict':'accepted'})`.execute(archive.db);
  for(let i=0;i<(id===5?9:10);i++)await sql`INSERT INTO match_players(match_id,player_slot,side,source_account_id,hero_id)
   VALUES(${id},${i<5?i:128+i-5},${i<5?'radiant':'dire'},${1001+i},${i+1})`.execute(archive.db);
  await sql`INSERT INTO provider_ingest_receipts(provider,provider_match_id,canonical_match_id,adapter_version,normalizer_version,
   context_sha256,payload_sha256,fetched_at,source_payload,status,reasons)
   VALUES('opendota',${String(id)},${id},'synthetic','synthetic',repeat('a',64),repeat('b',64),
    ${id===7?'2026-12-21T00:00:00.000Z':'2026-12-11T00:00:00.000Z'},'{}'::jsonb,${id===8?'partial':'accepted'},'[]'::jsonb)`.execute(archive.db);
 }
 await sql`INSERT INTO matches(id,started_at) VALUES(2,'2026-12-10')`.execute(local.db);
},60000);
afterAll(async()=>{await archive?.close();await local?.close();},30000);
test('separate read excludes duplicates, public/conflicting/incomplete/future maps and leaves working history unchanged',async()=>{
 const result=await readDescriptivePractice(local.db,archive.db,lineups,from,at,'Synthetic patch');
 expect(result).toMatchObject({status:'ready',mapCount:1,fetchedAt:'2026-12-11T00:00:00.000Z'});
 if(result.status==='ready')expect(result.players.map(p=>p.unknownPatchMaps)).toEqual(Array(10).fill(1));
 expect((await sql`SELECT id FROM matches`.execute(local.db)).rows).toHaveLength(1);
 expect((await sql`SELECT id FROM matches`.execute(archive.db)).rows).toHaveLength(10);
 expect((await sql`SELECT id FROM prediction_runs`.execute(local.db)).rows).toHaveLength(0);
});
test('unresolved identities return unavailable, not zero experience',async()=>{
 expect(await readDescriptivePractice(local.db,archive.db,{...lineups,teamA:['999','2','3','4','5']},from,at,'Synthetic patch'))
  .toEqual({status:'unavailable',reason:'IDENTITY_UNAVAILABLE'});
});
test('authenticated upcoming endpoint includes the optional archive contract',async()=>{
 await sql`UPDATE matches SET is_pro=true,ingest_state='accepted',duration_seconds=60,radiant_win=true WHERE id=2`.execute(local.db);
 await sql`INSERT INTO reviewed_map_patch VALUES(2,'Synthetic archive test',1,repeat('c',64),now(),'synthetic')`.execute(local.db);
 await publishTargetSchedule(local.db,[syntheticTargetMatch({providerMatchId:'901',seriesBestOf:3})]);
 const password=randomBytes(24).toString('hex');
 await new AuthService(local.db).provision('synthetic-descriptive',password);
 const api=await buildApp(readConfig({DATABASE_URL:local.url,DESCRIPTIVE_HISTORY_DATABASE_URL:archive.url}),{db:local.db,logger:false});
 try{
  const login=await api.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://localhost:5173'},payload:{login:'synthetic-descriptive',password}});
  const cookies=login.headers['set-cookie'],cookie=(Array.isArray(cookies)?cookies:[cookies??'']).map(c=>c.split(';')[0]).join('; ');
  const url='/api/v1/upcoming/901/series-forecast/patch-practice?teamA=1,2,3,4,5&teamB=6,7,8,9,10';
  expect((await api.inject({url})).statusCode).toBe(401);
  const response=await api.inject({url,headers:{cookie}});
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({status:'ready',descriptiveArchive:{status:'ready',source:'descriptive_archive'}});
  expect(response.json().descriptiveArchive.players).toHaveLength(10);
  expect(response.json().descriptiveArchive.mapCount).toBeGreaterThan(0);
  expect((await sql`SELECT id FROM matches`.execute(local.db)).rows).toHaveLength(1);
 }finally{await api.close();}
});
test('archive patch requires matching replay, reviewed build, provenance and evidence clocks',async()=>{
 const sha='d'.repeat(64),ref='replay_patch_lookup/1 SteamTracking/GameTracking-Dota2@'+'a'.repeat(40);
 await sql`INSERT INTO reviewed_server_patch VALUES(12346,'Synthetic patch',${'SteamTracking/GameTracking-Dota2@'+'a'.repeat(40)})`.execute(archive.db);
 await sql`INSERT INTO replay_patch_lookup(match_id,cluster,salt,status,server_version,header_sha256,fetched_at)
  VALUES(1,1,1,'header_read',12346,${sha},'2026-12-12')`.execute(archive.db);
 await sql`INSERT INTO reviewed_map_patch VALUES(1,'Synthetic patch',12346,${sha},'2026-12-13T00:00:00Z',${ref})`.execute(archive.db);
 const read=()=>readDescriptivePractice(local.db,archive.db,lineups,from,at,'Synthetic patch');
 const expectCounts=async(known:number,other:number,unknown:number)=>{
  const result=await read();expect(result.status).toBe('ready');
  if(result.status==='ready')expect([...result.players].sort((a,b)=>Number(a.playerId)-Number(b.playerId))).toEqual(lineups.teamA.concat(lineups.teamB).map(playerId=>({
   playerId,knownPatchMaps:known,otherPatchMaps:other,unknownPatchMaps:unknown,
  })));
 };
 await expectCounts(1,0,0);
 const other=await readDescriptivePractice(local.db,archive.db,lineups,from,at,'Another patch');
 if(other.status!=='ready')throw Error('archive_not_ready');
 expect(other.players[0]).toMatchObject({knownPatchMaps:0,otherPatchMaps:1,unknownPatchMaps:0});
 expect(other.patchEvidence).toEqual({basis:'replay_header',patchLabel:'Another patch',reviewedAt:'2026-12-13T00:00:00.000Z'});
 for(const change of [
  sql`UPDATE reviewed_map_patch SET header_sha256=repeat('e',64) WHERE match_id=1`,
  sql`UPDATE reviewed_map_patch SET server_version=12347 WHERE match_id=1`,
  sql`UPDATE reviewed_map_patch SET patch_label='Conflict' WHERE match_id=1`,
  sql`UPDATE reviewed_map_patch SET reviewed_at='2026-12-21' WHERE match_id=1`,
  sql`UPDATE reviewed_map_patch SET reviewed_at='2026-12-11' WHERE match_id=1`,
  sql`UPDATE reviewed_map_patch SET evidence_ref='unbound' WHERE match_id=1`,
 ]){
  await change.execute(archive.db);await expectCounts(0,0,1);
  await sql`UPDATE reviewed_map_patch SET header_sha256=${sha},server_version=12346,patch_label='Synthetic patch',
   reviewed_at='2026-12-13T00:00:00Z',evidence_ref=${ref} WHERE match_id=1`.execute(archive.db);
 }
 await sql`UPDATE replay_patch_lookup SET fetched_at='2026-12-21' WHERE match_id=1`.execute(archive.db);
 await expectCounts(0,0,1);
 await sql`UPDATE replay_patch_lookup SET fetched_at='2026-12-09' WHERE match_id=1`.execute(archive.db);
 await expectCounts(0,0,1);
 await sql`UPDATE replay_patch_lookup SET fetched_at='2026-12-12' WHERE match_id=1`.execute(archive.db);
 await sql`INSERT INTO patches(id,label,released_at) VALUES(12346,'Conflicting stored patch','2026-12-01')`.execute(archive.db);
 await sql`UPDATE matches SET patch_id=12346 WHERE id=1`.execute(archive.db);
 await expectCounts(0,0,1);
 await sql`UPDATE matches SET patch_id=NULL WHERE id=1`.execute(archive.db);
 await sql`DELETE FROM reviewed_server_patch WHERE server_version=12346`.execute(archive.db);
 await expectCounts(0,0,1);
});

test('Valve-only and overlapping evidence count once; late and pre-completion receipts are excluded',async()=>{
 await sql.raw(await readFile(new URL('../../../tools/research/descriptive-vps/valve-schema.sql',import.meta.url),'utf8')).execute(archive.db);
 await sql`INSERT INTO descriptive_valve_batches VALUES(repeat('a',64),now(),'synthetic')`.execute(archive.db);
 for(const id of [11,12,13]){
  await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro,ingest_state)
   VALUES(${id},'2026-12-10T00:00:00Z',60,true,true,'accepted')`.execute(archive.db);
  for(let i=0;i<10;i++)await sql`INSERT INTO match_players(match_id,player_slot,side,source_account_id,hero_id)
   VALUES(${id},${i<5?i:128+i-5},${i<5?'radiant':'dire'},${1001+i},${i+1})`.execute(archive.db);
 }
 for(const id of [1,11,12,13])await sql`INSERT INTO descriptive_valve_receipts(match_id,batch_sha256,provider,status,fetched_at,payload_sha256,source_url,raw_body)
  VALUES(${id},repeat('a',64),'valve','accepted',${id===12?'2026-12-21T00:00:00Z':id===13?'2026-12-10T00:00:00Z':'2026-12-12T00:00:00Z'},repeat('b',64),'synthetic','{}')`.execute(archive.db);
 const r=await readDescriptivePractice(local.db,archive.db,lineups,from,at,'Synthetic patch');
 expect(r).toMatchObject({status:'ready',mapCount:2,fetchedAt:'2026-12-12T00:00:00.000Z'});
 if(r.status==='ready')expect(r.players.map(p=>p.unknownPatchMaps)).toEqual(Array(10).fill(2));
 expect((await sql`SELECT id FROM matches`.execute(local.db)).rows).toHaveLength(1);
});

test('source failure produces explicit unavailable',async()=>{
 await archive.db.destroy();
 expect(await readDescriptivePractice(local.db,archive.db,lineups,from,at,'Synthetic patch')).toEqual({status:'unavailable',reason:'SOURCE_UNAVAILABLE'});
});
