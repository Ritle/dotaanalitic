import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {decide,hash,manifest,stamp,seal,open,projectRoles} from './decisions.mjs';
import {exchange} from './run.mjs';
import {receive} from './apply.mjs';
import {sql,RosterCatalogueRepository} from '../../packages/db/dist/index.js';
import {LineupTemplateRepository} from '../../apps/api/dist/modules/catalog/lineup-templates-repository.js';
import {testDatabase} from '../../tests/helpers/postgres.ts';
const device=()=>{const {privateKey:key,publicKey}=generateKeyPairSync('ed25519');
  return {key,pub:publicKey.export({format:'der',type:'spki'}).toString('base64')};};
const now=new Date(Date.now()-60000).toISOString();
const newer=new Date().toISOString();
function synthetic(){
  const players=[1,2,3,4,5].map(i=>({providerPlayerId:String(500+i),accountId:String(300+i)}));
  return {id:'101',name:'Synthetic',team:{provider:'pandascore',externalTeamId:'101',fetchedAt:now,payloadSha256:'a'.repeat(64)},
    context:'123',rosterSha256:'b'.repeat(64),rosterFetchedAt:now,binding:1,boundAt:now,revision:1,confirmedAt:now,players,roles:players.map(p=>p.accountId)};
}
test('device key, origin, content and distinct roles are bound',()=>{
 const row=synthetic(),a=device(),b=device();
 const data=manifest.parse({format:'owner-lineup-peer-v1',origin:'pc1',main:hash('m'),extra:hash('e'),rows:[row]});
 const file=seal(data,a.key);
 assert.deepEqual(open(file,'pc1',a.pub),data);
 assert.throws(()=>open(file,'pc2',a.pub));assert.throws(()=>open(file,'pc1',b.pub));
 file.data.rows[0].roles.reverse();assert.throws(()=>open(file,'pc1',a.pub));
 row.roles[1]=row.roles[0];assert.throws(()=>seal({...data,rows:[row]},a.key));
});
test('both devices changing, rollback, ambiguous initial differences and exact owner resolution',()=>{
 const a=synthetic(),b={...a,roles:a.roles.toReversed(),revision:2,confirmedAt:newer};
 const c={...b,roles:['302','301','303','304','305']};
 const base={local:stamp(a),peer:stamp(a)};
 assert.equal(decide(a,b,base),'import');assert.equal(decide(b,a,base),'waiting');
 assert.equal(decide(b,c,base),'review');assert.equal(decide(a,b),'review');
 assert.equal(decide(b,a,{local:stamp(b),peer:stamp(b)}),'review');
 const choice={local:stamp(a).hash,peer:stamp(b).hash,localTime:now,peerTime:newer,prefer:'peer'};
 assert.equal(decide(a,b,null,new Set(),choice),'import');
 assert.equal(decide(a,c,null,new Set(),choice),'review');
 assert.equal(decide(a,{...b,confirmedAt:now},null,new Set(),choice),'review');
});
test('linked Steam accounts preserve the actual selection and role',()=>{
 const a=synthetic(),b=structuredClone(a);b.roles[2]='401';b.players[2].accountId='401';
 assert.equal(decide(a,b),'review');
 assert.equal(decide(a,b,null,new Set(['303/401'])),'linked');
  const swap={...b,roles:['301','302','304','401','305'],revision:2,confirmedAt:newer};
  const base={local:stamp(a),peer:stamp(b),linked:true};
  assert.equal(decide(a,swap,base,new Set(['303/401'])),'import');
  assert.equal(decide(a,swap,base,new Set()),'review');
  assert.deepEqual(projectRoles(a,swap,new Set(['303/401'])).roles,['301','302','304','303','305']);
 b.roles.reverse();assert.equal(decide(a,b,null,new Set(['303/401'])),'review');
 assert.equal(decide({...a,roles:null,revision:0,confirmedAt:null},a),'import');
});
test('two isolated PostgreSQL databases import once in each direction and preserve conflicting edits',async()=>{
 const temps=[];
 try{
  const left=await testDatabase();temps.push(left);
  const right=await testDatabase();temps.push(right);
  const remote=left.db;
  await sql`CREATE TABLE IF NOT EXISTS research_artifacts(sha256 text PRIMARY KEY,body bytea NOT NULL,
    stored_at timestamptz NOT NULL DEFAULT clock_timestamp())`.execute(remote);
  const owner=randomUUID();
  for(const temp of temps){
    assert.match(new URL(temp.url).pathname,/^\/codex_ingest_[a-f0-9]{12}$/);
    await sql`INSERT INTO app_users(id,login,password_hash,account_role) VALUES(${owner},'synthetic-owner',repeat('x',40),'owner')`.execute(temp.db);
    for(let i=1;i<=6;i++){
      if(temp===right&&i===5)continue;
      const id=(temp===right?8000:4000)+i;
      await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(${id},'Twin',${300+i})`.execute(temp.db);
      await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
        VALUES(${id},'opendota',${String(300+i)},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(temp.db);
    }
  }
  const a=device(),b=device(),baseA={},baseB={};
  const fetchProfile=async id=>{
    assert.equal(id,'305');
    const rawBody=JSON.stringify({profile:{account_id:305,steamid:String(76561197960265728n+305n),personaname:'Twin',name:null}});
    return {rawBody,source:{endpoint:'/players/305',fetchedAt:new Date().toISOString(),payloadSha256:hash(rawBody)}};
  };
  const sendA=()=>exchange({local:left.db,remote,origin:'pc1',peer:'pc2',key:a.key,publicKey:b.pub,apply:true,base:baseA});
  const sendB=()=>exchange({local:right.db,remote,origin:'pc2',peer:'pc1',key:b.key,publicKey:a.pub,apply:true,base:baseB,fetchProfile});
  await receive(left.db,null,synthetic());
  await assert.rejects(sendA(),/peer_not_published/);
  const imported=await sendB();assert.equal(imported.teams[0].status,'applied',JSON.stringify(imported));
  assert.equal((await sendA()).teams[0].status,'same');
  assert.equal((await sendB()).teams[0].status,'same');
  async function edit(temp,order){
    const t=await new RosterCatalogueRepository(temp.db).latest(owner,'101');
    const repo=new LineupTemplateRepository(temp.db),current=(await repo.report(t.teamId)).current;
    return repo.save(owner,t.teamId,{confirmedByOwner:true,expectedRevision:current.revision,requestId:randomUUID(),
      lineup:order.map((i,n)=>({rolePos:n+1,playerId:t.players.find(p=>p.accountId===String(300+i)).playerId}))});
  }
  await edit(right,[1,2,3,5,4]);assert.equal((await sendB()).teams[0].status,'waiting');
  assert.equal((await sendA()).teams[0].status,'applied');
  assert.equal((await sendB()).teams[0].status,'same');
  const former=await new RosterCatalogueRepository(left.db).latest(owner,'101');
  const current=(await new LineupTemplateRepository(left.db).report(former.teamId)).current;
  const before={...synthetic(),boundAt:former.recordedAt,confirmedAt:current.confirmedAt,revision:current.revision,roles:['301','302','303','305','304']};
  const next=structuredClone(before);next.roles[4]='306';next.players[3]={providerPlayerId:'506',accountId:'306'};
  await receive(left.db,before,next);
  await assert.rejects(receive(left.db,before,next),/local_changed/);
  assert.equal((await sendA()).teams[0].status,'waiting');
  assert.equal((await sendB()).teams[0].status,'applied');
  assert.equal((await sendA()).teams[0].status,'same');
  await edit(left,[2,1,3,5,6]);await edit(right,[1,3,2,5,6]);
  await sendA();assert.equal((await sendB()).teams[0].status,'review');
  assert.equal((await sendA()).teams[0].status,'review');
  for(const t of temps){
   const rows=(await sql`SELECT revision FROM owner_lineup_templates ORDER BY revision`.execute(t.db)).rows;
   assert.deepEqual(rows.map(r=>r.revision),[1,2,3,4]);
  }
 }finally{for(const temp of temps.reverse())await temp.close();}
});
