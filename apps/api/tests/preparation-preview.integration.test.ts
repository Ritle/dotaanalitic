import {test,expect} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {sql,RosterCatalogueRepository} from '@dota/db';
import {testDatabase} from '../../../tests/helpers/postgres';
import {LineupTemplateRepository} from '../src/modules/catalog/lineup-templates-repository';
import {PreparationPreview} from '../src/modules/upcoming/preparation-preview';

const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const scope={tournamentId:'9007199254740993',providerTeamId:'700'};
const players=Array.from({length:5},(_,i)=>({playerId:String(100+i),providerPlayerId:String(800+i),accountId:String(2000+i),rolePos:i+1}));
async function fixture(){
 const temp=await testDatabase(),db=temp.db,owner=randomUUID();
 await sql`INSERT INTO app_users(id,login,password_hash) VALUES(${owner},'synthetic-preview',repeat('x',40))`.execute(db);
 await sql`INSERT INTO teams(id,name) VALUES(500,'Synthetic')`.execute(db);
 for(const p of players){
  await sql`INSERT INTO players(id,nickname) VALUES(${p.playerId},'Synthetic')`.execute(db);
  await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
   VALUES(${p.playerId},'opendota',${p.accountId},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
 }
 const now=new Date(Date.now()-1000).toISOString(),hash='a'.repeat(64),repo=new RosterCatalogueRepository(db);
 const binding=await repo.save(owner,{requestId:randomUUID(),providerTeamId:scope.providerTeamId,teamId:'500',expectedRevision:0,
  players:players.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,localPlayerId:p.playerId})),confirmedByOwner:true,rosterSha256:hash,registrySha256:null},
  {providerTeamId:scope.providerTeamId,teamId:'500',teamName:'Synthetic',revision:1,recordedAt:now,usable:true,
   players:players.map(({rolePos,...p})=>({...p,name:'Synthetic',proMaps:0,identityStatus:'verified' as const})),
   source:{provider:'local',fetchedAt:now,payloadSha256:hash,rosterFetchedAt:now,rosterSha256:hash}});
 await new LineupTemplateRepository(db).save(owner,'500',{requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,lineup:players.map(({playerId,rolePos})=>({playerId,rolePos}))});
 const snapshot={data:[{providerTeamId:scope.providerTeamId,name:'Synthetic',players:players.map(p=>({providerPlayerId:p.providerPlayerId,name:'Synthetic'}))}],
  source:{provider:'pandascore',adapterVersion:'synthetic-v1',endpoint:`/tournaments/${scope.tournamentId}/rosters`,fetchedAt:now,knownAt:null,payloadSha256:hash,attempts:1,rateLimitRemaining:null}};
 async function publish(value=snapshot,archive=true){
  const text=JSON.stringify(value),key='tournament:'+scope.tournamentId;
  await sql`INSERT INTO upcoming_source_cache(cache_key,payload,expires_at) VALUES(${key},${text}::jsonb,clock_timestamp()+interval '5 minutes')
   ON CONFLICT(cache_key) DO UPDATE SET payload=EXCLUDED.payload,expires_at=EXCLUDED.expires_at`.execute(db);
  if(archive)await sql`INSERT INTO upcoming_source_observations(cache_key,provider,source_endpoint,source_payload_sha256,source_fetched_at,snapshot_sha256,snapshot_text)
   VALUES(${key},'pandascore',${value.source.endpoint},${value.source.payloadSha256},${value.source.fetchedAt},${sha(text)},${text})`.execute(db);
 }
 await publish();
 return {...temp,owner,binding,snapshot,publish,preview:()=>new PreparationPreview(db).read(owner,scope)};
}
test('dry-run verifies source and identity contents, reuses manual roles and writes nothing',async()=>{
 const f=await fixture();try{
  const before=await sql`SELECT (SELECT count(*) FROM provider_player_links) AS links,(SELECT count(*) FROM expected_roster_catalogue_bindings) AS bindings,
   (SELECT count(*) FROM owner_lineup_templates) AS roles,(SELECT count(*) FROM preparation_authority.decisions) AS decisions`.execute(f.db);
  const first=await f.preview();expect(first.status).toBe('ready');expect(first.reasons).toEqual([]);
  expect(first.selection?.players).toEqual(players.map(({playerId,...p})=>p));
  expect(first.basis).toBe('owner_selection');expect(first.proofs?.roster.snapshot.source.knownAt).toBeNull();
  const replay=await f.preview();expect(replay.selection).toEqual(first.selection);expect(replay.proofs).toEqual(first.proofs);
  expect((await sql`SELECT (SELECT count(*) FROM provider_player_links) AS links,(SELECT count(*) FROM expected_roster_catalogue_bindings) AS bindings,
   (SELECT count(*) FROM owner_lineup_templates) AS roles,(SELECT count(*) FROM preparation_authority.decisions) AS decisions`.execute(f.db)).rows).toEqual(before.rows);
  const duplicate=structuredClone(f.snapshot);duplicate.data[0]!.players[1]!.providerPlayerId=duplicate.data[0]!.players[0]!.providerPlayerId;await f.publish(duplicate);
  expect((await f.preview()).reasons).toEqual(['source_duplicate_player']);
  const repeatedTeam=structuredClone(f.snapshot);repeatedTeam.data.push(repeatedTeam.data[0]!);await f.publish(repeatedTeam);
  expect((await f.preview()).reasons).toEqual(['source_duplicate_team']);await f.publish();
  await new LineupTemplateRepository(f.db).save(f.owner,'500',{requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,
   scope:{...scope,bindingRevision:1},lineup:players.map(p=>({playerId:p.playerId,rolePos:6-p.rolePos}))});
  expect((await f.preview()).selection?.players.map(p=>p.rolePos)).toEqual([5,4,3,2,1]);
  const extra=structuredClone(f.snapshot);extra.data[0]!.players.push({providerPlayerId:'999',name:'Reserve'});await f.publish(extra);
  expect((await f.preview()).status).toBe('ready'); // Owner-selected five from six is retained.
  extra.data[0]!.players.shift();await f.publish(extra);
  expect((await f.preview()).reasons).toContain('saved_five_changed');
  await f.publish();await sql`UPDATE upcoming_source_cache SET expires_at=now()-interval '1 second'`.execute(f.db);
  expect((await f.preview()).reasons).toContain('source_stale');
  const old=structuredClone(f.snapshot);old.source.fetchedAt=new Date(Date.now()-6*60000).toISOString();await f.publish(old);
  expect((await f.preview()).reasons).toContain('source_stale'); // Copying old data must not renew its age.
  const changed=structuredClone(f.snapshot);changed.data[0]!.name='Tampered';await f.publish(changed,false);
  expect((await f.preview()).reasons).toContain('source_receipt_mismatch');
  await f.publish();
  // Receipt 10 must beat receipt 9: IDs stay strings in JSON, but sort numerically in SQL.
  const overlapping=structuredClone(f.snapshot);overlapping.data.push({...overlapping.data[0]!,providerTeamId:'701'});await f.publish(overlapping);
  expect((await f.preview()).reasons).toContain('entrant_overlap');
  await f.publish();
  await sql`INSERT INTO player_account_evidence(player_id,provider,external_account_id,link_status,event_at,known_at,fetched_at,evidence_ref,source,evidence_sha256)
   VALUES(101,'opendota','2000','verified',NULL,NULL,date_trunc('milliseconds',now()-interval '1 second'),'synthetic-conflict','synthetic',${'b'.repeat(64)})`.execute(f.db);
  expect((await f.preview()).reasons).toContain('identity_conflict');
  await sql`UPDATE app_users SET is_active=false WHERE id=${f.owner}`.execute(f.db);
  await expect(f.preview()).rejects.toMatchObject({code:'owner_unavailable'});
 }finally{await f.close();}
},60000);

test('CLI reports missing roles and refuses apply or overwrite; missing receipts are unavailable',async()=>{
 const f=await fixture(),folder=await mkdtemp(join(tmpdir(),'preparation-preview-')),output=join(folder,'report.json');
 try{
  await sql`INSERT INTO teams(id,name) VALUES(501,'Synthetic new organization')`.execute(f.db);
  await sql`INSERT INTO provider_team_catalogue(provider,external_team_id,team_id,source) VALUES('pandascore',704,501,'{}')`.execute(f.db);
  const fresh=structuredClone(f.snapshot);fresh.data[0]!.providerTeamId='704';await f.publish(fresh);
  const read=()=>new PreparationPreview(f.db).read(f.owner,{...scope,providerTeamId:'704'});
  const result=await read();expect(result.status).toBe('review');expect(result.reasons).toEqual(['roles_missing']);
  expect(result.selection?.players.every(p=>p.rolePos===null)).toBe(true);
  const cli=fileURLToPath(new URL('../../../tools/preparation/preview.mjs',import.meta.url));
  const args=[cli,'--tournament',scope.tournamentId,'--output',output];
  const run=(argv=args)=>execFileSync(process.execPath,argv,{env:{...process.env,DATABASE_URL:f.url},windowsHide:true,stdio:'pipe'}).toString();
  expect(JSON.parse(run())).toMatchObject({dryRun:true,teams:1,ready:0,review:1});
  const contents=await readFile(output,'utf8');expect(JSON.parse(contents).reports[0].reasons).toEqual(['roles_missing']);
  expect(()=>run()).toThrow();expect(await readFile(output,'utf8')).toBe(contents);
  expect(()=>run([...args,'--apply'])).toThrow();
  const unrecorded=structuredClone(fresh);unrecorded.source.payloadSha256='f'.repeat(64);await f.publish(unrecorded,false);
  expect((await read()).reasons).toEqual(['source_receipt_missing']);
  const future=structuredClone(fresh);future.source.fetchedAt=new Date(Date.now()+60000).toISOString();await f.publish(future,false);
  expect((await read()).reasons).toEqual(['source_invalid']);
 }finally{await f.close();await rm(output,{force:true});await rmdir(folder);}
},60000);

test('new five requires stable links, roles are never inferred from provider order',async()=>{
 const f=await fixture();try{
  // A new tournament entrant reuses existing player links, not a guessed nickname.
  const fresh=structuredClone(f.snapshot);fresh.data[0]!.providerTeamId='702';await f.publish(fresh);
  await sql`INSERT INTO provider_team_catalogue(provider,external_team_id,team_id,source) VALUES('pandascore',702,500,'{}')`.execute(f.db);
  const read=()=>new PreparationPreview(f.db).read(f.owner,{...scope,providerTeamId:'702'});
  const first=await read();expect(first.status).toBe('ready');expect(first.basis).toBe('verified_links');
  fresh.data[0]!.players.push({providerPlayerId:'890',name:'Reserve'});await f.publish(fresh);
  expect((await read()).reasons).toEqual(['five_requires_selection']);fresh.data[0]!.players.pop();
  fresh.data[0]!.players.reverse();await f.publish(fresh);
  expect((await read()).selection?.players).toEqual(first.selection?.players);
  await new LineupTemplateRepository(f.db).save(f.owner,'500',{requestId:randomUUID(),expectedRevision:1,confirmedByOwner:true,
   lineup:players.map(p=>({playerId:p.playerId,rolePos:p.rolePos}))});
  // Extra entrant has a different provider ID but the same verified game account.
  await sql`INSERT INTO provider_player_links(owner_user_id,provider,external_player_id,player_id,account_id,binding_id)
   SELECT ${f.owner},'pandascore',899,100,'2000',id FROM expected_roster_catalogue_bindings LIMIT 1`.execute(f.db);
  fresh.data.push({providerTeamId:'703',name:'Other',players:[{providerPlayerId:'899',name:'Other nickname'}]});await f.publish(fresh);
  expect((await read()).reasons).toContain('entrant_overlap');
  fresh.data.pop();fresh.data[0]!.players[0]!.providerPlayerId='898';await f.publish(fresh);
  expect((await read()).reasons).toContain('account_link_missing');
 }finally{await f.close();}
},60000);
