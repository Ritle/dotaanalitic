import {afterAll,beforeAll,expect,test} from 'vitest';
import {randomUUID,createHash} from 'node:crypto';
import {testDatabase} from '../../../tests/helpers/postgres';
import {sql} from '@dota/db';
import {saveAccountFive,saveAccountFiveRoles} from '../src/modules/upcoming/account-five-store';
import {prepareTeam} from '../../../tools/preparation/vps/cycle.mjs';
let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async()=>{database=await testDatabase();},90000);
afterAll(async()=>{await database?.close();},30000);
const scope={tournamentId:'901',providerTeamId:'701'},savedScope={tournamentId:'901',teamId:'701'};
const players=Array.from({length:5},(_,i)=>({accountId:String(101+i),name:'Synthetic '+i,profile:{source:'local',fetchedAt:new Date().toISOString(),sha256:'c'.repeat(64)}}));
const roles=players.map((p,i)=>({accountId:p.accountId,rolePos:i+1}));
test('worker follows owner revisions; stale subscriptions cannot fetch history; no identity or owner writes',async()=>{
 const db=database.db,owner=randomUUID(),at=new Date().toISOString(),hash='a'.repeat(64);
 await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic-account-worker',repeat('x',40))`.execute(db);
 const body=JSON.stringify({data:[{providerTeamId:'701',name:'Synthetic',players:[]}],source:{provider:'pandascore',adapterVersion:'synthetic-v1',endpoint:'/tournaments/901/rosters',fetchedAt:at,knownAt:null,payloadSha256:hash,attempts:1,rateLimitRemaining:null}});
 await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at) VALUES(901,1,now()+interval '1 hour',now()-interval '1 minute')`.execute(db);
 const [{id}]=(await sql`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
 VALUES(901,1,'pandascore',${body},${createHash('sha256').update(body).digest('hex')},${at}) RETURNING id`.execute(db)).rows;
 const selection={tournamentId:'901',providerTeamId:'701',rosterSha256:hash,basis:'owner_selected_map_participants',players,
 map:{id:'910001',provider:'valve',side:'radiant',teamId:'71',startedAt:new Date(Date.now()-86400000).toISOString(),fetchedAt:at,sha256:'b'.repeat(64)}};
 await saveAccountFive(db,savedScope,{requestId:randomUUID(),expectedRevision:0,rosterSha256:hash,mapId:'910001',side:'radiant',mapSha256:'b'.repeat(64),confirmedByOwner:true},selection);
 const run=()=>db.transaction().execute(tx=>prepareTeam(tx,owner,scope,id));
 const demand=()=>sql`SELECT accounts FROM preparation_authority.current_history_demands`.execute(db);
 expect(await run()).toEqual({status:'review',reasons:['roles_missing'],changed:false});
 expect((await demand()).rows).toEqual([{accounts:players.map(p=>p.accountId)}]);
 await sql`INSERT INTO preparation_authority.history_coverage(accounts,checked_at,exact_maps,usable_maps,stable,report)
 VALUES(${JSON.stringify(players.map(p=>p.accountId))}::jsonb,now(),0,0,false,'{}')`.execute(db);
 expect((await sql`SELECT * FROM preparation_authority.gap_requests`.execute(db)).rows).toHaveLength(1);
 await saveAccountFiveRoles(db,savedScope,{requestId:randomUUID(),expectedRevision:1,roles,confirmedByOwner:true});
 expect((await demand()).rows).toHaveLength(0);
 expect((await sql`SELECT * FROM preparation_authority.gap_requests`.execute(db)).rows).toHaveLength(0);
 expect(await run()).toEqual({status:'ready',reasons:[],changed:false});
 expect((await demand()).rows).toHaveLength(1);
 expect((await sql`SELECT decision_revision,account_five_revision FROM preparation_authority.worker_results`.execute(db)).rows[0]).toEqual({decision_revision:null,account_five_revision:2});
 expect(await run()).toEqual({status:'ready',reasons:[],changed:false});
 expect((await sql`SELECT * FROM preparation_authority.account_five_selections`.execute(db)).rows).toHaveLength(2);
 for(const table of ['preparation_authority.decisions','provider_player_links','owner_lineup_templates'])expect((await sql.raw('SELECT * FROM '+table).execute(db)).rows).toHaveLength(0);
 // A newer owner edit races the cycle. Only the exact checked head can remain eligible.
 await Promise.all([run(),saveAccountFiveRoles(db,savedScope,{requestId:randomUUID(),expectedRevision:2,roles:roles.map(p=>({...p,rolePos:6-p.rolePos})),confirmedByOwner:true})]);
 const [head]=(await sql`SELECT account_five_revision FROM preparation_authority.worker_results`.execute(db)).rows;
 expect([2,3]).toContain(head.account_five_revision);
 expect((await demand()).rows.length).toBe(head.account_five_revision===3?1:0);
 await run();expect((await demand()).rows).toHaveLength(1);
 // A conflicting latest selection in another team invalidates subscriptions immediately.
 const otherScope={tournamentId:'901',teamId:'702'};
 const otherRequest=revision=>({requestId:randomUUID(),expectedRevision:revision,rosterSha256:hash,mapId:'910001',side:'radiant',mapSha256:'b'.repeat(64),confirmedByOwner:true});
 await saveAccountFive(db,otherScope,otherRequest(0),{...selection,providerTeamId:'702'});
 expect((await demand()).rows).toHaveLength(0);
 expect(await run()).toEqual({status:'review',reasons:['entrant_overlap'],changed:false});
 await saveAccountFive(db,otherScope,otherRequest(1),{...selection,providerTeamId:'702',players:players.map((p,i)=>({...p,accountId:String(401+i)}))});
 await run();expect((await demand()).rows).toHaveLength(1);
 // A failed or inactive stage suspends subscriptions without changing the owner decision.
 await sql`UPDATE preparation_authority.worker_stages SET failure='source_unavailable' WHERE stage=901`.execute(db);
 expect((await demand()).rows).toHaveLength(0);
 await sql`UPDATE preparation_authority.worker_stages SET failure=NULL,watch_until=now()-interval '1 minute' WHERE stage=901`.execute(db);
 expect((await demand()).rows).toHaveLength(0);
 await sql`UPDATE preparation_authority.worker_stages SET watch_until=now()+interval '1 hour' WHERE stage=901`.execute(db);
 expect((await demand()).rows).toHaveLength(1);
 // Changed source hash suspends history instead of guessing identities from registration names.
 const changed=JSON.parse(body);changed.source.payloadSha256='d'.repeat(64);changed.source.fetchedAt=new Date().toISOString();
 const nextBody=JSON.stringify(changed);
 const [next]=(await sql`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at)
 VALUES(901,1,'pandascore',${nextBody},${createHash('sha256').update(nextBody).digest('hex')},${changed.source.fetchedAt}) RETURNING id`.execute(db)).rows;
 expect((await demand()).rows).toHaveLength(0);
 expect(await db.transaction().execute(tx=>prepareTeam(tx,owner,scope,next.id))).toEqual({status:'review',reasons:['saved_five_changed'],changed:false});
 expect((await demand()).rows).toHaveLength(0);
 expect((await sql`SELECT * FROM preparation_authority.history_demand`.execute(db)).rows).toHaveLength(0);
});

test('validated history subscription survives the 15-minute timer but expires after 30 minutes',async()=>{
 const db=database.db;
 for(const [stage,age] of [['903',9],['904',31]] as const){
  const ago=(minutes:number)=>new Date(Date.now()-minutes*60000).toISOString();
  const checkedAt=ago(age),fetchedAt=ago(age+1),recordedAt=ago(age+0.5);
  const accounts=players.map((p,i)=>({...p,accountId:String(501+i),profile:{...p.profile,fetchedAt:ago(age+5)}}));
  const body=JSON.stringify({data:[{providerTeamId:'703',name:'Synthetic',players:[]}],source:{provider:'pandascore',
   adapterVersion:'synthetic-v1',endpoint:'/tournaments/'+stage+'/rosters',fetchedAt,knownAt:null,payloadSha256:'a'.repeat(64),attempts:1,rateLimitRemaining:null}});
  await sql`INSERT INTO preparation_authority.worker_stages(stage,schedule_id,watch_until,attempted_at)
   VALUES(${stage},1,now()+interval '1 hour',${fetchedAt})`.execute(db);
  const [receipt]=(await sql`INSERT INTO preparation_authority.worker_rosters(stage,schedule_id,origin,body,digest,fetched_at,recorded_at)
   VALUES(${stage},1,'pandascore',${body},${createHash('sha256').update(body).digest('hex')},${fetchedAt},${recordedAt}) RETURNING id`.execute(db)).rows;
  const selection={tournamentId:stage,providerTeamId:'703',rosterSha256:'a'.repeat(64),basis:'owner_selected_map_participants',players:accounts,
   roles:accounts.map((p,i)=>({accountId:p.accountId,rolePos:i+1})),map:{id:'910003',provider:'valve',side:'radiant',teamId:'73',startedAt:ago(age+100),fetchedAt:ago(age+5),sha256:'b'.repeat(64)}};
  // Synthetic immutable audit times model a completed earlier worker pass, not an actual owner edit.
  await sql`INSERT INTO preparation_authority.account_five_selections(tournament_id,provider_team_id,revision,request_id,request,selection,recorded_at)
   VALUES(${stage},703,1,${randomUUID()},'{}',${JSON.stringify(selection)}::jsonb,${ago(age+3)})`.execute(db);
  await sql`INSERT INTO preparation_authority.worker_results(stage,receipt_id,provider_team_id,status,reasons,account_five_revision,checked_at)
   VALUES(${stage},${receipt.id},703,'ready','{}',1,${checkedAt})`.execute(db);
  await sql`INSERT INTO preparation_authority.history_demand(stage,provider_team_id,accounts)
   VALUES(${stage},703,${JSON.stringify(accounts.map(p=>p.accountId))}::jsonb)`.execute(db);
 }
 expect((await sql`SELECT stage FROM preparation_authority.current_history_demands WHERE stage IN(903,904) ORDER BY stage`.execute(db)).rows).toEqual([{stage:'903'}]);
});
