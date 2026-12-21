import {test,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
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
