import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {testDatabase} from '../../tests/helpers/postgres.ts';
import {sql,RosterCatalogueRepository} from '../../packages/db/dist/index.js';
import {LineupTemplateRepository} from '../../apps/api/dist/modules/catalog/lineup-templates-repository.js';
import {receive} from './apply.mjs';
import {head} from './exchange.mjs';
import {scopedManifest,sealScoped,openScoped} from './scoped-data.mjs';
import {exchangeScoped,targetFor,receiveScoped} from './scoped.mjs';
const device=()=>{const {privateKey:key,publicKey}=generateKeyPairSync('ed25519');return {key,pub:publicKey.export({format:'der',type:'spki'}).toString('base64')};};
const at=new Date(Date.now()-60000).toISOString();
const fixture=()=>({id:'101',name:'Synthetic scopes',team:{provider:'pandascore',externalTeamId:'101',fetchedAt:at,payloadSha256:'a'.repeat(64)},context:null,rosterSha256:'b'.repeat(64),rosterFetchedAt:at,binding:1,boundAt:at,revision:1,confirmedAt:at,players:[1,2,3,4,5].map(i=>({providerPlayerId:String(500+i),accountId:String(300+i)})),roles:['301','302','303','304','305']});
const scoped=()=>({tournamentId:'123',providerTeamId:'101',bindingRevision:1,boundAt:at,rosterSha256:'b'.repeat(64),roleRevision:2,rolesConfirmedAt:at,players:fixture().players.map((p,i)=>({...p,role:i+1}))});
test('scoped signature binds tournament, origin, exact accounts and role order',()=>{
 const a=device(),b=device(),data={format:'owner-lineup-peer-v2',origin:'pc1',main:'a'.repeat(64),extra:'b'.repeat(64),rows:[scoped()]};
 const file=sealScoped(data,a.key);assert.deepEqual(openScoped(file,'pc1',a.pub),data);
 assert.throws(()=>openScoped(file,'pc2',a.pub));assert.throws(()=>openScoped(file,'pc1',b.pub));
 file.data.rows[0].tournamentId='124';assert.throws(()=>openScoped(file,'pc1',a.pub));
 assert.throws(()=>scopedManifest.parse({...data,rows:[scoped(),scoped()]}));
 assert.throws(()=>scopedManifest.parse({...data,rows:[{...scoped(),tournamentId:undefined}]}));
 assert.throws(()=>scopedManifest.parse({...data,rows:[{...scoped(),players:scoped().players.map(p=>({...p,accountId:'301'}))}]}));
});

test('V2 exchanges between isolated databases preserve general roles, local revisions and conflicts', {timeout:120000},async()=>{
 const temps=[],owner=randomUUID(),a=device(),b=device(),baseA={},baseB={};
 try{
  for(let n=0;n<2;n++){
   const temp=await testDatabase();temps.push(temp);assert.match(new URL(temp.url).pathname,/^\/codex_ingest_[a-f0-9]{12}$/);
   await sql`INSERT INTO app_users(id,login,password_hash,account_role) VALUES(${owner},'synthetic-owner',repeat('x',40),'owner')`.execute(temp.db);
   for(let i=1;i<=6;i++){
    const id=4000+n*1000+i;
    await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(${id},'Synthetic',${300+i})`.execute(temp.db);
    await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at) VALUES(${id},'opendota',${String(300+i)},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(temp.db);
   }
   await receive(temp.db,null,fixture());
  }
  const [left,right]=temps,remote=left.db;
  await sql`CREATE TABLE IF NOT EXISTS research_artifacts(sha256 text PRIMARY KEY,body bytea NOT NULL,stored_at timestamptz NOT NULL DEFAULT clock_timestamp())`.execute(remote);
  const binding=async temp=>new RosterCatalogueRepository(temp.db).latest(owner,'101');
  const rebind=async temp=>{
   const repo=new RosterCatalogueRepository(temp.db),current=await binding(temp);
   const row=(await sql`SELECT request FROM expected_roster_catalogue_bindings WHERE provider_team_id=101 ORDER BY revision DESC LIMIT 1`.execute(temp.db)).rows[0];
   return repo.save(owner,{...row.request,requestId:randomUUID(),expectedRevision:current.revision},
    {...current,revision:current.revision+1,recordedAt:new Date().toISOString()});
  };
  await rebind(right); // Local revisions intentionally differ between devices.
  const roles=async(temp,tournamentId)=>{
   const bound=await binding(temp),repo=new LineupTemplateRepository(temp.db);
   return repo.current(bound.teamId,tournamentId?{tournamentId,providerTeamId:'101',bindingRevision:bound.revision}:undefined);
  };
  const edit=async(temp,tournamentId,order)=>{
   const bound=await binding(temp),current=await roles(temp,tournamentId);
   return new LineupTemplateRepository(temp.db).save(owner,bound.teamId,{confirmedByOwner:true,requestId:randomUUID(),expectedRevision:current?.revision??0,
    ...(tournamentId?{scope:{tournamentId,providerTeamId:'101',bindingRevision:bound.revision}}:{}),lineup:order.map((n,i)=>({rolePos:i+1,playerId:bound.players.find(p=>p.accountId===String(300+n)).playerId}))});
  };
  const sendA=()=>exchangeScoped({local:left.db,remote,origin:'pc1',peer:'pc2',key:a.key,publicKey:b.pub,apply:true,base:baseA});
  const sendB=()=>exchangeScoped({local:right.db,remote,origin:'pc2',peer:'pc1',key:b.key,publicKey:a.pub,apply:true,base:baseB});
  assert.equal((await sendA()).status,'peer_pending');
  assert.equal((await head(remote,'owner-lineup-peer-v2','pc1')).body.format,'owner-lineup-peer-v2');
  await sendB();
  const generalA=await roles(left),generalB=await roles(right);
  await edit(left,'123',[1,2,3,5,4]);await sendA();
  assert.equal((await sendB()).items[0].status,'applied');
  await sendA();assert.equal((await sendB()).items[0].status,'same');
  assert.deepEqual(await roles(left),generalA);assert.deepEqual(await roles(right),generalB);
  assert.deepEqual((await roles(right,'123')).lineup.map(p=>p.playerId),['5001','5002','5003','5005','5004']);
  assert.equal((await roles(right,'123')).scope.bindingRevision,2);
  assert.equal((await roles(left,'123')).scope.bindingRevision,1);
  const rowsBefore=(await sql`SELECT count(*)::int AS n FROM owner_lineup_templates`.execute(right.db)).rows[0].n;
  await sendB();assert.equal((await sql`SELECT count(*)::int AS n FROM owner_lineup_templates`.execute(right.db)).rows[0].n,rowsBefore);
  await edit(right,'124',[2,1,3,4,5]);await sendB();assert.equal((await sendA()).items.find(r=>r.key==='124:101').status,'applied');
  assert.deepEqual(await roles(left),generalA);assert.deepEqual(await roles(right),generalB);
  await sendB();await sendA();
  await edit(left,'123',[2,1,3,5,4]);await edit(right,'123',[1,3,2,5,4]);
  const kept=await roles(right,'123');await sendA();assert.equal((await sendB()).items.find(r=>r.key==='123:101').status,'review');assert.deepEqual(await roles(right,'123'),kept);
  // A stale local target cannot overwrite a subsequent owner edit.
  const target=await targetFor(right.db,scoped());
  await edit(right,'123',[3,1,2,5,4]);await assert.rejects(receiveScoped(right.db,target,scoped()),/role_changed/);
  // Different accounts/rosters must never create a new binding automatically.
  const mismatch=scoped();mismatch.players[0].accountId='306';assert.equal((await targetFor(right.db,mismatch)).status,'binding_mismatch');
  await sql`INSERT INTO player_comparison_accounts(primary_id,additional_id,owner_id,source_url) VALUES(5001,5006,${owner}::uuid,'https://example.test/synthetic')`.execute(right.db);
  const mapped=await targetFor(right.db,{...mismatch,tournamentId:'125'});assert.equal(mapped.status,'ready');assert.equal(mapped.lineup[0].playerId,'5001');
  await receiveScoped(right.db,mapped,{...mismatch,tournamentId:'125'});assert.equal((await roles(right,'125')).lineup[0].playerId,'5001');
  const revokeTarget=await targetFor(right.db,{...mismatch,tournamentId:'126'});
  await sql`UPDATE player_comparison_accounts SET revoked_at=clock_timestamp()`.execute(right.db);
  await assert.rejects(receiveScoped(right.db,revokeTarget,{...mismatch,tournamentId:'126'}),/binding_changed/);
  assert.equal(await roles(right,'126'),null);
  const missing={...scoped(),providerTeamId:'999'};assert.equal((await targetFor(right.db,missing)).status,'waiting_accounts');
  const historical124=await roles(right,'124');await rebind(right);
  const rebound=await sendB();assert.equal(rebound.items.find(r=>r.key==='124:101').status,'review');
  assert.equal(await roles(right,'124'),null);
  assert.equal((await sql`SELECT count(*)::int AS n FROM owner_lineup_templates WHERE revision=${historical124.revision}`.execute(right.db)).rows[0].n,1);
  const independent=[{...scoped(),tournamentId:'130'},{...scoped(),tournamentId:'131'}];
  const independentTargets=await Promise.all(independent.map(row=>targetFor(right.db,row)));
  const written=await Promise.all(independent.map((row,i)=>receiveScoped(right.db,independentTargets[i],row)));
  assert.equal(new Set(written.map(r=>r.revision)).size,2);
  assert(written.every(r=>r.scope.bindingRevision===3));
  const competing=[{...scoped(),tournamentId:'132'},{...scoped(),tournamentId:'132',players:scoped().players.toReversed().map((p,i)=>({...p,role:i+1}))}];
  const competingTargets=await Promise.all(competing.map(row=>targetFor(right.db,row)));
  const settled=await Promise.allSettled(competing.map((row,i)=>receiveScoped(right.db,competingTargets[i],row)));
  assert.equal(settled.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(settled.find(r=>r.status==='rejected').reason.message,'role_changed');
  assert.deepEqual(await roles(right),generalB);
 }finally{for(const temp of temps.reverse())await temp.close();}
});
