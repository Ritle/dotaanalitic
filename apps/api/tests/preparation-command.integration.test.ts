import {test,expect} from 'vitest';
import {cycle} from '../../../tools/preparation/vps/cycle.mjs';
import {refreshHistory} from '../../../tools/preparation/vps/history.mjs';
import {roleTrial} from '../../../tools/preparation/vps/history-fill/roles.mjs';
import {sample} from '../../../tests/fixtures/preparation-role-projection.mjs';
import {discover,pageLimit} from '../../../tools/preparation/vps/discovery.mjs';
import {readFile} from 'node:fs/promises';
import {createDatabase} from '@dota/db';
import {createHash,randomUUID} from 'node:crypto';
import {sql,RosterCatalogueRepository,PreparationAuthority,MatchContextRepository} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {readConfig} from '../src/config';
import {LineupTemplateRepository} from '../src/modules/catalog/lineup-templates-repository';
import {PreparationCommandService} from '../src/modules/upcoming/preparation-command';
const scope={tournamentId:'77',providerTeamId:'700'};
const players=Array.from({length:5},(_,i)=>({playerId:String(100+i),providerPlayerId:String(800+i),accountId:String(2000+i),rolePos:i+1}));
const input=(expectedRevision=0)=>({requestId:randomUUID(),expectedRevision,scope});
async function fixture(manual=true){
 const temp=await testDatabase(),db=temp.db,owner=randomUUID();
 await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic-command',repeat('x',40))`.execute(db);
 await sql`INSERT INTO teams(id,name) VALUES(500,'Synthetic'),(501,'Synthetic opponents')`.execute(db);
 for(let i=0;i<10;i++){
  await sql`INSERT INTO players(id,nickname) VALUES(${100+i},'Synthetic')`.execute(db);
  await sql`INSERT INTO heroes(id,internal_name,localized_name) VALUES(${i+1},${'synthetic_'+i},'Synthetic')`.execute(db);
  await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
   VALUES(${100+i},'opendota',${String(2000+i)},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
 }
 const now=new Date(Date.now()-1000).toISOString(),hash='a'.repeat(64);
 await new RosterCatalogueRepository(db).save(owner,{requestId:randomUUID(),providerTeamId:'700',teamId:'500',expectedRevision:0,
  players:players.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,localPlayerId:p.playerId})),confirmedByOwner:true,rosterSha256:hash,registrySha256:null},
  {providerTeamId:'700',teamId:'500',teamName:'Synthetic',revision:1,recordedAt:now,usable:true,
   players:players.map(({rolePos,...p})=>({...p,name:'Synthetic',proMaps:0,identityStatus:'verified' as const})),
   source:{provider:'local',fetchedAt:now,payloadSha256:hash,rosterFetchedAt:now,rosterSha256:hash}});
 if(manual)await new LineupTemplateRepository(db).save(owner,'500',{requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
  lineup:players.map(({playerId,rolePos})=>({playerId,rolePos}))});
 let calls=0;
 const config=readConfig({DATABASE_URL:temp.url,PANDASCORE_API_TOKEN:'synthetic-preparation-token'});
 const service=new PreparationCommandService(db,config,async url=>{
  expect(String(url)).toContain('/tournaments/77/rosters');calls++;
  return new Response(JSON.stringify({type:'Team',rosters:[{id:700,name:'Synthetic',players:players.map(p=>({id:Number(p.providerPlayerId),name:'Synthetic'}))}]}));
 });
 return {...temp,owner,service,calls:()=>calls};
}

async function seedSchedule(db:Awaited<ReturnType<typeof fixture>>['db']){
  await sql`CREATE SCHEMA schedule_feed; CREATE SCHEMA bo3_watch;
    CREATE TABLE schedule_feed.pages(id bigint,snapshot_text text,snapshot_sha256 text,fetched_at timestamptz,recorded_at timestamptz DEFAULT clock_timestamp());
    CREATE TABLE bo3_watch.rosters(stage bigint,body text,digest text,fetched_at timestamptz,recorded_at timestamptz DEFAULT clock_timestamp(),failure text)`.execute(db);
  const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
  const source={provider:'pandascore',adapterVersion:'synthetic',attempts:1,rateLimitRemaining:null,knownAt:null,
   payloadSha256:sha('fixture'),fetchedAt:new Date(Date.now()-10000).toISOString()};
  const schedule=JSON.stringify({source:{...source,endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20'},
   data:[{providerMatchId:'501',name:null,status:'not_started',scheduledAt:new Date(Date.now()+3600000).toISOString(),
    tournament:{providerTournamentId:'77',name:null},league:{providerLeagueId:'4',name:null},eventSeries:null,seriesBestOf:3,opponents:[]}]});
  await sql`INSERT INTO schedule_feed.pages(id,snapshot_text,snapshot_sha256,fetched_at) VALUES(1,${schedule},${sha(schedule)},${source.fetchedAt})`.execute(db);
  const snapshot={source:{...source,endpoint:'/tournaments/77/rosters'},data:[
   {providerTeamId:'700',name:null,players:players.map(p=>({providerPlayerId:p.providerPlayerId,name:null}))},
   {providerTeamId:'701',name:null,players:[]}]};
  const roster=JSON.stringify(snapshot);
  await sql`INSERT INTO bo3_watch.rosters(stage,body,digest,fetched_at) VALUES(77,${roster},${sha(roster)},${source.fetchedAt})`.execute(db);
  return snapshot;
}

test('discovery scans bounded pages once, tolerates gaps and preserves page-one and explicit stage provenance',async()=>{
 const f=await fixture(false),db=f.db;
 try{
  const {source}=await seedSchedule(db);
  let calls=0;
  const data=(stage:string,n:number)=>Array.from({length:n},(_,i)=>({providerMatchId:String(500+i),name:null,
    status:'not_started',scheduledAt:new Date(Date.now()+3600000).toISOString(),
    tournament:{providerTournamentId:stage,name:null},league:{providerLeagueId:'4',name:null},eventSeries:null,seriesBestOf:3,opponents:[]}));
  const readPage=async(page:number,n=20)=>{
   calls++;
   return {source:{...source,endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page='+page+'&per_page=20',
    fetchedAt:new Date().toISOString()},data:data(String(76+page),n).map((m,i)=>({...m,providerMatchId:String(500+page*20+i)}))};
  };
  const due=()=>sql`UPDATE preparation_authority.discovery SET next_at=now()`.execute(db);
  expect(await discover(db,readPage)).toEqual({status:'idle'});
  expect(calls).toBe(0);
  const [first]=(await sql<{snapshot_text:string}>`SELECT snapshot_text FROM schedule_feed.pages`.execute(db)).rows;
  const body=JSON.stringify({...JSON.parse(first!.snapshot_text),data:data('77',20)});
  await sql`UPDATE schedule_feed.pages SET snapshot_text=${body},snapshot_sha256=${createHash('sha256').update(body).digest('hex')}`.execute(db);
  await due();
  const results=await Promise.all([discover(db,readPage),discover(db,readPage)]);
  expect(results).toContainEqual({status:'published',page:2,matches:20,stages:1,capped:false});
  expect(calls).toBe(1);
  expect(await discover(db,readPage)).toEqual({status:'idle'});
  const roster=async(id:string)=>({source:{...source,endpoint:'/tournaments/'+id+'/rosters',fetchedAt:new Date().toISOString()},
    data:[{providerTeamId:'710',name:null,players:[]}]});
  expect(await cycle(db,roster)).toMatchObject({stage:'77'});
  expect(await cycle(db,roster)).toMatchObject({stage:'78'});
  expect((await sql`SELECT p.page,r.stage FROM preparation_authority.worker_rosters r
    JOIN preparation_authority.extra_pages p ON p.id=r.extra_id`.execute(db)).rows).toEqual([{stage:'78',page:2}]);
  await due();
  expect(await discover(db,()=>readPage(2))).toMatchObject({status:'failed',page:3,reason:'invalid_page'});
  expect(await discover(db,readPage)).toEqual({status:'idle'});
  await due();
  expect(await discover(db,async()=>{throw Object.assign(Error(),{code:'source_rate_limited',retryAfterMs:1800000});}))
   .toMatchObject({status:'failed',page:2,reason:'source_rate_limited'});
  expect((await sql`SELECT next_at>now()+interval '29 minutes' AS held FROM preparation_authority.discovery`.execute(db)).rows[0]).toEqual({held:true});
  for(let page=2;page<=pageLimit;page++){
   await due();
   expect(await discover(db,readPage)).toMatchObject({status:'published',page,capped:page===pageLimit});
  }
  await due();
  expect(await discover(db,p=>readPage(p,1))).toMatchObject({page:2,matches:1});
  expect((await sql`SELECT page,capped FROM preparation_authority.discovery`.execute(db)).rows[0]).toEqual({page:2,capped:false});
  expect((await sql`SELECT snapshot_text FROM schedule_feed.pages`.execute(db)).rows).toEqual([{snapshot_text:body}]);
  await sql`UPDATE preparation_authority.worker_stages SET next_at=now()+interval '1 hour'`.execute(db);
  await sql`INSERT INTO preparation_authority.stage_pins(stage,revision,until_at) VALUES(88,1,now()+interval '1 day')`.execute(db);
  expect(await cycle(db,roster)).toMatchObject({stage:'88',status:'completed'});
  expect((await sql`SELECT pin_revision,extra_id FROM preparation_authority.worker_rosters WHERE stage=88`.execute(db)).rows[0])
   .toEqual({pin_revision:1,extra_id:null});
  await expect(sql`INSERT INTO preparation_authority.stage_pins(stage,revision,until_at) VALUES(88,1,NULL)`.execute(db)).rejects.toThrow('pin_revision_changed');
  await sql`UPDATE preparation_authority.worker_stages SET next_at=now() WHERE stage=88`.execute(db);
  expect(await cycle(db,async(id:string)=>{
   await sql`INSERT INTO preparation_authority.stage_pins(stage,revision,until_at) VALUES(88,2,NULL)`.execute(db);
   return roster(id);
  })).toMatchObject({status:'lease_expired'});
  expect(await cycle(db,roster)).toEqual({status:'idle'});
  expect((await sql`SELECT stage FROM preparation_authority.stage_scope WHERE watch_until>now() AND stage=88`.execute(db)).rows).toEqual([]);
  await sql`UPDATE schedule_feed.pages SET fetched_at=now()-interval '6 minutes'`.execute(db);
  await due();
  expect(await discover(db,async()=>{throw Error('must not fetch');})).toEqual({status:'idle'});
 }finally{await f.close();}
},90000);

test('VPS cycle verifies all entrants before pairing, reuses receipts and protects both manual scopes',async()=>{
 const f=await fixture();const db=f.db;
 try{
  const snapshot=await seedSchedule(db);
  const roles=players.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,role:6-p.rolePos}));
  await sql`SELECT preparation_authority.save_general_lineup(700,0,${randomUUID()},'roles',${JSON.stringify(roles)})`.execute(db);
  let calls=0;
  const load=async()=>{calls++;return {...snapshot,source:{...snapshot.source,fetchedAt:new Date().toISOString()}};};
  const due=()=>sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(db);
  expect(await cycle(db,load)).toMatchObject({status:'completed',origin:'shared',saved:1,ready:1,review:1});
  expect(await cycle(db,load)).toMatchObject({status:'idle'});expect(calls).toBe(0);
  const authority=new PreparationAuthority(db);
  const first=(await authority.current(f.owner,scope))!;
  expect(first.selection.players.map(p=>p.rolePos)).toEqual([5,4,3,2,1]);
  await sql`DELETE FROM bo3_watch.rosters`.execute(db);
  await due();
  const races=await Promise.all([cycle(db,load),cycle(db,load)]);
  expect(races.some(r=>r.status==='completed'&&r.saved===0)).toBe(true);
  expect(calls).toBe(1);
  expect(await authority.current(f.owner,scope)).toEqual(first);
  expect((await sql`SELECT * FROM preparation_authority.history_demand`.execute(db)).rows).toHaveLength(1);
  await due();
  expect(await cycle(db,async()=>({...await load(),data:[]}))).toMatchObject({status:'awaiting_rosters',stage:'77'});
  expect(await authority.current(f.owner,scope)).toEqual(first);
  expect((await sql`SELECT * FROM preparation_authority.history_demand`.execute(db)).rows).toHaveLength(1);
  expect(await cycle(db,load)).toMatchObject({status:'idle'});
  await due();
  expect(await cycle(db,load)).toMatchObject({status:'completed',ready:1,saved:0});
  const ambiguous=[...snapshot.data,{providerTeamId:'702',name:null,players:[{providerPlayerId:'890',name:null}]},
    {providerTeamId:'703',name:null,players:[{providerPlayerId:'890',name:null}]}];
  await due();
  expect(await cycle(db,async()=>({...await load(),data:ambiguous}))).toMatchObject({
    ready:1,review:3,saved:0,reasons:{entrant_overlap:2,five_requires_selection:1}});
  await due();
  expect(await cycle(db,async()=>({...await load(),data:[...snapshot.data,{providerTeamId:'704',name:null,
    players:[{providerPlayerId:'800',name:null}]}]}))).toMatchObject({ready:0,reasons:{entrant_overlap:2}});
  expect(await authority.current(f.owner,scope)).toEqual(first);
  await authority.owner(f.owner,{...input(1),selection:first.selection});
  await due();
  expect(await cycle(db,load)).toMatchObject({ready:0,reasons:{manual_protected:1}});
  expect((await authority.current(f.owner,scope))?.origin).toBe('owner');
  expect((await sql`SELECT * FROM preparation_authority.history_demand`.execute(db)).rows).toHaveLength(0);
  await due();
  expect(await cycle(db,async()=>{throw Object.assign(Error(),{code:'source_rate_limited'});})).toMatchObject({status:'failed',reason:'source_rate_limited'});
  expect(await cycle(db,load)).toMatchObject({status:'idle'});
  await sql`UPDATE schedule_feed.pages SET fetched_at=now()-interval '6 minutes'`.execute(db);
  await due();expect(await cycle(db,load)).toMatchObject({status:'schedule_unavailable'});
  expect((await sql`SELECT * FROM upcoming_source_observations`.execute(db)).rows).toHaveLength(0);
 }finally{await f.close();}
},90000);

test('acceptance counts a newly paired meeting once and excludes changed or failed checks',async()=>{
 const f=await fixture(),db=f.db;
 try{
  const snapshot=await seedSchedule(db);
  const other=players.map((p,i)=>({...p,playerId:String(105+i),providerPlayerId:String(805+i),accountId:String(2005+i)}));
  const hash='b'.repeat(64),now=new Date(Date.now()-1000).toISOString();
  await new RosterCatalogueRepository(db).save(f.owner,{requestId:randomUUID(),providerTeamId:'701',teamId:'501',expectedRevision:0,
   players:other.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,localPlayerId:p.playerId})),confirmedByOwner:true,rosterSha256:hash,registrySha256:null},
   {providerTeamId:'701',teamId:'501',teamName:'Synthetic opponents',revision:1,recordedAt:now,usable:true,
    players:other.map(({rolePos,...p})=>({...p,name:'Synthetic',proMaps:0,identityStatus:'verified' as const})),
    source:{provider:'local',fetchedAt:now,payloadSha256:hash,rosterFetchedAt:now,rosterSha256:hash}});
  const asRoles=(rows:typeof players)=>rows.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,role:p.rolePos}));
  const roles=asRoles(other);
  await sql`SELECT preparation_authority.save_general_lineup(700,0,${randomUUID()},'roles',${JSON.stringify(asRoles(players))})`.execute(db);
  await sql`SELECT preparation_authority.save_general_lineup(701,0,${randomUUID()},'roles',${JSON.stringify(roles)})`.execute(db);
  const query=await readFile(new URL('../../../tools/preparation/vps/acceptance.sql',import.meta.url),'utf8');
  const windowQuery=await readFile(new URL('../../../tools/preparation/vps/acceptance-window.sql',import.meta.url),'utf8');
  const windowReport=async(from:string,until:string)=>db.transaction().execute(async tx=>{
   await sql`SET TRANSACTION READ ONLY`.execute(tx);
   await sql`SELECT set_config('preparation.window_from',${from},true),
     set_config('preparation.window_until',${until},true)`.execute(tx);
   return (await sql.raw<{report:unknown}>(windowQuery).execute(tx)).rows[0]!.report;
  });
  const clock=async()=>(await sql<{stamp:string}>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp`.execute(db)).rows[0]!.stamp;
  const report=async()=>db.transaction().execute(async tx=>{
   await sql`SET TRANSACTION READ ONLY`.execute(tx);
   return (await sql.raw<{report:unknown}>(query).execute(tx)).rows[0]!.report;
  });
  const load=async()=>({...snapshot,source:{...snapshot.source,fetchedAt:new Date().toISOString()},
   data:[snapshot.data[0],{providerTeamId:'701',name:null,players:other.map(p=>({providerPlayerId:p.providerPlayerId,name:null}))}]});
  await sql`DELETE FROM bo3_watch.rosters`.execute(db);
  expect(await cycle(db,load)).toMatchObject({ready:2,saved:2});
  expect(await report()).toMatchObject({ready:2,bothReady:0,paired:0,recheckedFirstRevision:0});
  const start=(await sql<{at:Date}>`SELECT min(fetched_at) AS at FROM preparation_authority.worker_rosters`.execute(db)).rows[0]!.at.toISOString();
  const split=await clock();
  expect(await windowReport(start,split)).toMatchObject({powerState:'not_verified',directReceipts:1,sharedReceipts:0,
   firstDecisions:2,revisions:0,retainedChecks:2,retainedRechecks:0});
  expect(await windowReport(split,start)).toEqual({status:'invalid_window'});
  expect(await windowReport(start,'2999-01-01T00:00:00Z')).toEqual({status:'invalid_window'});
  expect(await windowReport(start.slice(0,-1),split)).toEqual({status:'invalid_window'});
  expect(await windowReport('2000-01-01T00:00:00Z',start)).toMatchObject({directReceipts:0,firstDecisions:0});
  const savedAt=(await sql<{stamp:string}>`SELECT to_char(min(recorded_at) AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp FROM preparation_authority.decisions`.execute(db)).rows[0]!.stamp;
  expect(await windowReport(start,savedAt)).toMatchObject({directReceipts:1,firstDecisions:0});
  expect(await windowReport(savedAt,split)).toMatchObject({directReceipts:0,firstDecisions:0});
  const [first]=(await sql<{snapshot_text:string}>`SELECT snapshot_text FROM schedule_feed.pages`.execute(db)).rows;
  const base=JSON.parse(first!.snapshot_text),match=base.data[0],opponents=(...ids:string[])=>ids.map(providerTeamId=>({providerTeamId,name:null}));
  const date=new Date().toISOString();
  const body=JSON.stringify({...base,source:{...base.source,fetchedAt:date},data:[
   {...match,opponents:opponents('701','700')},{...match,providerMatchId:'502',opponents:opponents('700')},
   {...match,providerMatchId:'503',scheduledAt:date,opponents:opponents('700','701')},
   {...match,providerMatchId:'504',opponents:opponents('700','700')}]});
  await sql`INSERT INTO schedule_feed.pages(id,snapshot_text,snapshot_sha256,fetched_at)
    VALUES(2,${body},${createHash('sha256').update(body).digest('hex')},${date})`.execute(db);
  await sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(db);
  expect(await cycle(db,load)).toMatchObject({ready:2,saved:0});
  expect(await report()).toMatchObject({upcoming:3,paired:1,readyMeetings:['501'],bothReady:1,oneReady:0,
   pairsCompleted:1,completedStages:['77'],recheckedFirstRevision:2,generalRolesMatch:2});
  expect(await windowReport(start,split)).toMatchObject({firstDecisions:2,retainedChecks:0,retainedRechecks:0});
  expect(await windowReport(split,await clock())).toMatchObject({firstDecisions:0,directReceipts:1,retainedRechecks:2});
  await sql`SELECT preparation_authority.save_general_lineup(701,1,${randomUUID()},'roles',
    ${JSON.stringify(roles.map(p=>({...p,role:6-p.role})))})`.execute(db);
  expect(await report()).toMatchObject({ready:1,changed:1,bothReady:0,oneReady:1});
  await sql`UPDATE preparation_authority.worker_stages SET failure='awaiting_rosters'`.execute(db);
  expect(await report()).toMatchObject({checked:0,ready:0,oneReady:0,awaitingRosters:1});
  await sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(db);
  expect(await cycle(db,async()=>({...await load(),data:[]}))).toMatchObject({status:'awaiting_rosters'});
  expect(await windowReport(start,await clock())).toMatchObject({directReceipts:3,emptyReceipts:1,
   firstDecisions:2,revisions:0,retainedRechecks:2});
 }finally{await f.close();}
},90000);

test('outcome-free trial protects stale evidence, saves one proof, respects owner and general roles',async()=>{
 const f=await fixture(false),db=f.db;
 try{
  const snapshot=await seedSchedule(db);
  const authority=new PreparationAuthority(db);
  const load=async()=>({...snapshot,source:{...snapshot.source,fetchedAt:new Date().toISOString()}});
  const attempt=async(newer:number)=>{
   const data=sample({newer});
   await sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(db);
   return cycle(db,load,roleTrial(data.request,data.receipt()));
  };
  expect(await attempt(0)).toMatchObject({ready:0,reasons:{roles_missing:1}});
  await sql`DELETE FROM bo3_watch.rosters`.execute(db);
  await sql`INSERT INTO preparation_authority.history_coverage(accounts,checked_at,exact_maps,usable_maps,stable,report)
    SELECT accounts,now(),1,0,false,'{}' FROM preparation_authority.history_demand`.execute(db);
  expect(await attempt(0)).toMatchObject({ready:0,saved:0});
  await sql`UPDATE preparation_authority.history_coverage SET exact_maps=0`.execute(db);
  expect(await attempt(25)).toMatchObject({ready:0,saved:0,reasons:{roles_missing:1}});
  expect(await authority.current(f.owner,scope)).toBeNull();
  const data=sample();
  const trial=roleTrial(data.request,data.receipt());
  const repeat=async()=>{
   await sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(db);
   return cycle(db,load,trial);
  };
  expect(await repeat()).toMatchObject({ready:1,saved:1});
  expect(await repeat()).toMatchObject({ready:1,saved:0});
  const current=await authority.current(f.owner,scope);
  expect(current).toMatchObject({origin:'automatic',revision:1,selection:{policyVersion:'opendota-relative-lane-roles-v1'}});
  expect(current!.selection.players.map(p=>p.rolePos)).toEqual([1,2,3,4,5]);
  const receipts=(await sql<{evidence_text:string}>`SELECT evidence_text FROM preparation_authority.validation_receipts`.execute(db)).rows;
  expect(receipts).toHaveLength(1);
  expect(receipts[0]!.evidence_text).not.toMatch(/radiant_win|gold_per_min|duration/);
  const proof=JSON.parse(receipts[0]!.evidence_text).proofs;
  expect(proof.roles.sides).toHaveLength(3);
  expect(proof.roleSource.payloadSha256).toBe(data.receipt().source.payloadSha256);
  const roles=players.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,role:6-p.rolePos}));
  await sql`SELECT preparation_authority.save_general_lineup(700,0,${randomUUID()},'roles',${JSON.stringify(roles)})`.execute(db);
  expect(await repeat()).toMatchObject({ready:1,saved:1});
  const general=await authority.current(f.owner,scope);
  expect(general!.selection.players.map(p=>p.rolePos)).toEqual([5,4,3,2,1]);
  await authority.owner(f.owner,{...input(2),selection:general!.selection});
  expect(await repeat()).toMatchObject({ready:0,saved:0,reasons:{manual_protected:1}});
  expect((await authority.current(f.owner,scope))?.origin).toBe('owner');
 }finally{await f.close();}
},60000);

test('worker reuses shared operator accounts before catalogue replication, rejects changes and overlapping opponents',async()=>{
 const f=await fixture(false),db=f.db;
 try{
  const snapshot=await seedSchedule(db);
  await sql`DELETE FROM bo3_watch.rosters`.execute(db);
  const pairs=players.map((p,i)=>({providerPlayerId:String(900+i),accountId:String(2005+i),role:p.rolePos}));
  const team=snapshot.data[0]!;
  team.providerTeamId='702';
  team.players=pairs.map(p=>({providerPlayerId:p.providerPlayerId,name:null}));
  const repeat=async()=>{
   await sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(db);
   return cycle(db,async()=>({...snapshot,source:{...snapshot.source,fetchedAt:new Date().toISOString()}}));
  };
  expect(await repeat()).toMatchObject({ready:0,reasons:{account_link_missing:1}});
  await sql`SELECT preparation_authority.save_general_lineup(702,0,${randomUUID()},'roles',${JSON.stringify(pairs)})`.execute(db);
  expect(await repeat()).toMatchObject({ready:1,saved:1});
  expect(await repeat()).toMatchObject({ready:1,saved:0});
  const saved=await new PreparationAuthority(db).current(f.owner,{...scope,providerTeamId:'702'});
  expect(saved?.selection.players).toEqual(pairs.map(({role,...p})=>({...p,rolePos:role})));
  team.players[0]!.providerPlayerId='999';
  expect(await repeat()).toMatchObject({ready:0,reasons:{shared_accounts_changed:1}});
  team.players[0]!.providerPlayerId='900';
  const other=pairs.map((p,i)=>({...p,providerPlayerId:String(950+i)}));
  await sql`SELECT preparation_authority.save_general_lineup(701,0,${randomUUID()},'roles',${JSON.stringify(other)})`.execute(db);
  snapshot.data[1]!.players=other.map(p=>({providerPlayerId:p.providerPlayerId,name:null}));
  expect(await repeat()).toMatchObject({ready:0,saved:0,reasons:{entrant_overlap:2}});
  snapshot.data[1]!.players=[];
  const conflict=pairs.map((p,i)=>({...p,accountId:players[i]!.accountId}));
  await sql`SELECT preparation_authority.save_general_lineup(703,0,${randomUUID()},'roles',${JSON.stringify(conflict)})`.execute(db);
  team.providerTeamId='703';
  expect(await repeat()).toMatchObject({ready:0,saved:0,reasons:{account_link_conflict:1}});
 }finally{await f.close();}
},60000);

test('VPS history consumes one subscription per five and uses only consistent same-side evidence on fresh validation',async()=>{
 const f=await fixture(false),db=f.db;
 const name='prep_archive_'+randomUUID().replaceAll('-','');
 const url=new URL(f.url);url.pathname='/'+name;
 const archive=createDatabase(url.toString());
 let created=false;
 try{
  const snapshot=await seedSchedule(db);
  const load=async()=>({...snapshot,source:{...snapshot.source,fetchedAt:new Date().toISOString()}});
  const repeat=async()=>{
   await sql`UPDATE preparation_authority.worker_stages SET next_at=now()`.execute(db);
   return cycle(db,load);
  };
  expect(await cycle(db,load)).toMatchObject({ready:0,reasons:{roles_missing:1}});
  await sql`DELETE FROM bo3_watch.rosters`.execute(db);
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(db);created=true;
  for(const path of ['research/descriptive-vps/schema.sql','preparation/vps/role-receipts.sql']){
   await sql.raw(await readFile(new URL('../../../tools/'+path,import.meta.url),'utf8')).execute(archive);
  }
  const refresh=async()=>{
   await sql`UPDATE preparation_authority.history_coverage SET checked_at=now()-interval '16 minutes'`.execute(db);
   return refreshHistory(db,archive);
  };
  const insert=async(id:number,mode='normal')=>{
   const start=Math.floor(Date.now()/1000)-(mode==='old'?32:1)*86400+id;
   await sql`INSERT INTO matches VALUES(${id},to_timestamp(${start}),1500,true,true,${mode==='conflict'?'conflict':'accepted'},NULL)`.execute(archive);
   const rows=[];
   for(let i=0;i<10;i++){
    const side=Number(i>=5)^(id%2),pos=i%5,slot=128*side+pos;
    const account=2000+(mode==='split'&&pos===0?(i+5)%10:i);
    await sql`INSERT INTO match_players VALUES(${id},${slot},${account},${i+1})`.execute(archive);
    rows.push({player_slot:slot,account_id:mode==='wrong'&&i===0?9999:account,
     lane_role:[1,2,3,3,1][pos],gold_per_min:mode==='swap'&&i===4?800:600-50*pos});
   }
   const payload={match_id:id,start_time:start,duration:1500,radiant_win:true,players:rows.reverse()};
   await sql`INSERT INTO provider_ingest_receipts(provider,provider_match_id,canonical_match_id,status,fetched_at,payload_sha256,source_payload)
    VALUES('opendota',${String(id)},${id},'accepted',now()+make_interval(days=>${mode==='future'?1:0}),repeat('a',64),${JSON.stringify(payload)})`.execute(archive);
  };
  expect(await refresh()).toMatchObject({fives:1,withExactFive:0,stable:0});
  expect(await refreshHistory(db,archive)).toEqual({status:'idle'});
  for(const [i,mode] of ['normal','normal','split','old','conflict','future','wrong'].entries())await insert(i+1,mode);
  expect(await refresh()).toMatchObject({withExactFive:1,stable:0});
  expect((await sql`SELECT exact_maps,usable_maps,report->'counts' AS counts FROM preparation_authority.history_coverage`.execute(db)).rows)
   .toMatchObject([{exact_maps:3,usable_maps:2,counts:{2000:4}}]);
  expect(await repeat()).toMatchObject({ready:0,reasons:{roles_missing:1}});
  await insert(8);
  expect(await refresh()).toMatchObject({stable:1});
  expect(await repeat()).toMatchObject({saved:1,ready:1});
  const decision=(await new PreparationAuthority(db).current(f.owner,scope))!;
  expect(decision.origin).toBe('automatic');
  expect(decision.selection.players.map(p=>p.rolePos)).toEqual([1,2,3,4,5]);
  expect((await sql`SELECT jsonb_array_length(evidence_text::jsonb#>'{proofs,roles,sides}') AS n
    FROM preparation_authority.validation_receipts`.execute(db)).rows).toEqual([{n:3}]);
  await refresh();
  expect(await repeat()).toMatchObject({saved:0,ready:1});
  // Same verified players at an unmapped new organization. No template or team ID is copied.
  snapshot.data[0]!.providerTeamId='702';
  expect(await repeat()).toMatchObject({saved:1,ready:1});
  const transferred=await new PreparationAuthority(db).current(f.owner,{...scope,providerTeamId:'702'});
  expect(transferred?.selection.policyVersion).toBe('archive-exact-five-roles-v1');
  expect(transferred?.selection.players).toEqual(decision.selection.players);
  snapshot.data[0]!.providerTeamId='700';
  await sql`UPDATE preparation_authority.history_coverage SET checked_at=now()-interval '16 minutes'`.execute(db);
  expect(await repeat()).toMatchObject({ready:0,reasons:{roles_missing:1}});
  await insert(9,'swap');
  expect(await refresh()).toMatchObject({stable:0});
  expect(await repeat()).toMatchObject({ready:0,reasons:{roles_missing:1}});
  const roles=players.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,role:6-p.rolePos}));
  await sql`SELECT preparation_authority.save_general_lineup(700,0,${randomUUID()},'roles',${JSON.stringify(roles)})`.execute(db);
  expect(await repeat()).toMatchObject({ready:1,saved:1});
  expect((await new PreparationAuthority(db).current(f.owner,scope))!.selection.players.map(p=>p.rolePos)).toEqual([5,4,3,2,1]);
 }finally{
  await archive.destroy();
  if(created)await sql`DROP DATABASE ${sql.id(name)}`.execute(db);
  await f.close();
 }
},90000);
test('one command refreshes, validates, saves immutable evidence and replays without another source request',async()=>{
 const f=await fixture();try{
  const command=input(),first=await f.service.run(f.owner,command);
  expect(first).toMatchObject({status:'saved',decision:{origin:'automatic',revision:1},replayed:false});expect(f.calls()).toBe(1);
  const proof=(await sql<{evidence_text:string}>`SELECT evidence_text FROM preparation_authority.validation_receipts`.execute(f.db)).rows[0]!;
  expect(JSON.parse(proof.evidence_text).proofs.roles.lineup).toHaveLength(5);
  const concurrent=await Promise.all([f.service.run(f.owner,command),f.service.run(f.owner,command)]);
  expect(concurrent.every(r=>r.status==='saved'&&r.replayed)).toBe(true);expect(f.calls()).toBe(1);
  await sql`UPDATE upcoming_source_cache SET expires_at=now()-interval '1 second'`.execute(f.db);
  expect(await f.service.run(f.owner,command)).toMatchObject({status:'saved',replayed:true});expect(f.calls()).toBe(1);
  await expect(f.service.run(f.owner,{...command,expectedRevision:1})).rejects.toMatchObject({code:'request_conflict'});
  await expect(f.service.run(f.owner,input())).rejects.toMatchObject({code:'revision_conflict'});expect(f.calls()).toBe(1);
  await expect(sql`UPDATE preparation_authority.validation_receipts SET evidence_text='{}'`.execute(f.db)).rejects.toThrow();
  await expect(sql`DELETE FROM preparation_authority.validation_receipts`.execute(f.db)).rejects.toThrow();
  const current=await new PreparationAuthority(f.db).current(f.owner,scope);expect(current).not.toBeNull();
  const selection=structuredClone(current!.selection);[selection.players[0]!.rolePos,selection.players[1]!.rolePos]=[2,1];
  await new PreparationAuthority(f.db).owner(f.owner,{...input(1),selection});
  await expect(f.service.run(f.owner,input(2))).rejects.toMatchObject({code:'manual_protected'});
  expect((await new PreparationAuthority(f.db).current(f.owner,scope))!.selection).toEqual(selection);
  expect((await sql<{n:string}>`SELECT count(*)::text n FROM preparation_authority.validation_receipts`.execute(f.db)).rows[0]!.n).toBe('1');
  await sql`UPDATE app_users SET is_active=false WHERE id=${f.owner}`.execute(f.db);
  await expect(f.service.run(f.owner,command)).rejects.toMatchObject({code:'owner_unavailable'});
 }finally{await f.close();}
},90000);

test('receipt failure rolls back the decision; concurrent changed-role commands have one winner',async()=>{
 const f=await fixture();try{
  await sql`CREATE FUNCTION preparation_authority.synthetic_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic_validation_failure'; END; $$`.execute(f.db);
  await sql`CREATE TRIGGER synthetic_reject BEFORE INSERT ON preparation_authority.validation_receipts FOR EACH ROW EXECUTE FUNCTION preparation_authority.synthetic_reject()`.execute(f.db);
  const command=input();await expect(f.service.run(f.owner,command)).rejects.toThrow('synthetic_validation_failure');
  expect((await sql<{n:string}>`SELECT count(*)::text n FROM preparation_authority.decisions`.execute(f.db)).rows[0]!.n).toBe('0');
  expect((await sql<{n:string}>`SELECT count(*)::text n FROM preparation_authority.requests`.execute(f.db)).rows[0]!.n).toBe('0');
  await sql`DROP TRIGGER synthetic_reject ON preparation_authority.validation_receipts`.execute(f.db);
  expect(await f.service.run(f.owner,command)).toMatchObject({status:'saved',replayed:false});expect(f.calls()).toBe(1);
  await new LineupTemplateRepository(f.db).save(f.owner,'500',{requestId:randomUUID(),expectedRevision:1,confirmedByOwner:true,
   lineup:players.map(p=>({playerId:p.playerId,rolePos:6-p.rolePos}))});
  const races=await Promise.allSettled([f.service.run(f.owner,input(1)),f.service.run(f.owner,input(1))]);
  expect(races.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  expect(races.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'revision_conflict'}});
  expect((await new PreparationAuthority(f.db).current(f.owner,scope))!.selection.players.map(p=>p.rolePos)).toEqual([5,4,3,2,1]);
  expect(f.calls()).toBe(1);
 }finally{await f.close();}
},90000);

test('source failure and untrusted command fields cannot create confirmations',async()=>{
 const f=await fixture();try{
  const failed=new PreparationCommandService(f.db,readConfig({DATABASE_URL:f.url,PANDASCORE_API_TOKEN:'synthetic-failure-token'}),
   async()=>new Response('{}',{status:429,headers:{'retry-after':'60'}}));
  expect(await failed.run(f.owner,input())).toMatchObject({status:'unavailable'});
  expect((await sql<{n:string}>`SELECT count(*)::text n FROM preparation_authority.decisions`.execute(f.db)).rows[0]!.n).toBe('0');
  await expect(f.service.run(f.owner,{...input(),origin:'owner'} as ReturnType<typeof input>)).rejects.toThrow();
  expect(f.calls()).toBe(0);
  expect((await sql<{n:string}>`SELECT count(*)::text n FROM owner_lineup_templates`.execute(f.db)).rows[0]!.n).toBe('1');
 }finally{await f.close();}
},90000);

test('a concurrent legacy owner edit is reread after the shared team lock',async()=>{
 const f=await fixture();let unlock=()=>{};
 let editing:Promise<unknown>|undefined;
 try{
  let acquired=()=>{};const locked=new Promise<void>(resolve=>{acquired=resolve;});
  const release=new Promise<void>(resolve=>{unlock=resolve;});
  editing=f.db.transaction().execute(async tx=>{
   await sql`SELECT pg_advisory_xact_lock(hashtextextended('lineup-template-team:500',0))`.execute(tx);
   acquired();await release;
   return new LineupTemplateRepository(tx).save(f.owner,'500',{requestId:randomUUID(),expectedRevision:1,confirmedByOwner:true,
    lineup:players.map(p=>({playerId:p.playerId,rolePos:6-p.rolePos}))});
  });
  await locked;
  const running=f.service.run(f.owner,input()).then(value=>({value}),error=>({error}));
  let blocked=false;
  for(let i=0;i<100&&!blocked;i++){
   blocked=(await sql<{blocked:boolean}>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
    AND pid<>pg_backend_pid() AND wait_event='advisory') AS blocked`.execute(f.db)).rows[0]!.blocked;
   if(!blocked)await new Promise(resolve=>setTimeout(resolve,20));
  }
  unlock();await editing;
  const outcome=await running;expect(blocked).toBe(true);
  expect(outcome).toHaveProperty('value');
  if(!('value' in outcome)||outcome.value.status!=='saved')throw Error('expected concurrent command to save');
  expect(outcome.value.decision.selection.players.map(p=>p.rolePos)).toEqual([5,4,3,2,1]);
  const proof=(await sql<{evidence_text:string}>`SELECT evidence_text FROM preparation_authority.validation_receipts`.execute(f.db)).rows[0]!;
  expect(JSON.parse(proof.evidence_text).proofs.roles.revision).toBe(2);
 }finally{unlock();await editing?.catch(()=>{});await f.close();}
},90000);

test('existing exact-five pro policy supplies inferred roles; two maps and split sides cannot qualify',async()=>{
 const f=await fixture(false);try{
  const context=new MatchContextRepository(f.db);
  async function map(id:number,split=false){
   const at=new Date(Date.now()-id*86400000).toISOString(),fetchedAt=new Date(Date.now()-1000).toISOString();
   await sql`INSERT INTO matches(id,started_at,duration_seconds,radiant_win,is_pro,radiant_team_id,dire_team_id)
    VALUES(${id},${at},1800,true,true,500,501)`.execute(f.db);
   for(let i=0;i<10;i++)await sql`INSERT INTO match_players(match_id,player_slot,side,hero_id,player_id,source_account_id)
    VALUES(${id},${i<5?i:128+i-5},${i<5?'radiant':'dire'},${i+1},${100+(split?(i===4?5:i===5?4:i):i)},${2000+(split?(i===4?5:i===5?4:i):i)})`.execute(f.db);
   await context.append({matchId:String(id),fact:{field:'roles',value:players.map(p=>({playerSlot:Number(p.rolePos)-1,playerId:p.playerId,
    rolePos:p.rolePos,basis:'confirmed',confidence:1}))},eventAt:null,knownAt:null,fetchedAt,availability:'retrospective_fact',earliestStage:'post_match',
    provider:'synthetic',providerRecordId:null,evidenceRef:'synthetic:roles',adapterVersion:'synthetic-v1',reviewState:'accepted'});
  }
  await map(1);await map(2);await map(3,true);
  expect(await f.service.run(f.owner,input())).toMatchObject({status:'review',reasons:['roles_missing']});
  await map(4);
  const ready=await f.service.run(f.owner,input());expect(ready).toMatchObject({status:'saved',decision:{origin:'automatic'}});
  if(ready.status!=='saved')throw Error('expected saved decision');
  expect(ready.decision.selection.players.map(p=>p.rolePos)).toEqual([1,2,3,4,5]);expect(f.calls()).toBe(1);
  const text=(await sql<{evidence_text:string}>`SELECT evidence_text FROM preparation_authority.validation_receipts`.execute(f.db)).rows[0]!.evidence_text;
  expect(JSON.parse(text).proofs.roles).toMatchObject({kind:'automatic',policyVersion:'exact-five-pro-roles-v1'});
  expect((await sql<{n:string}>`SELECT count(*)::text n FROM automatic_lineup_roles`.execute(f.db)).rows[0]!.n).toBe('0');
 }finally{await f.close();}
},90000);
