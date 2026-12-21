import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {testDatabase} from '../../tests/helpers/postgres.ts';
import {sql,RosterCatalogueRepository} from '../../packages/db/dist/index.js';
import {LineupTemplateRepository} from '../../apps/api/dist/modules/catalog/lineup-templates-repository.js';
assert.ok(process.env.LINEUP_PEER_REVIEW_ROOT,'Set LINEUP_PEER_REVIEW_ROOT to the extracted archive or installed checkout');
const {receive}=await import(pathToFileURL(resolve(process.env.LINEUP_PEER_REVIEW_ROOT,'scripts/lineup-peer/apply.mjs')).href);
await mkdir('.tools',{recursive:true});
const output=resolve('.tools/peer-review-compat-observations.json');
const observations=[];
const at=new Date(Date.now()-60000).toISOString();
const fixture=()=>({id:'101',name:'Synthetic peer compatibility',team:{provider:'pandascore',externalTeamId:'101',fetchedAt:at,payloadSha256:'a'.repeat(64)},
 context:'123',rosterSha256:'b'.repeat(64),rosterFetchedAt:at,binding:1,boundAt:at,revision:1,confirmedAt:at,
 players:[1,2,3,4,5].map(i=>({providerPlayerId:String(500+i),accountId:String(300+i)})),roles:['301','302','303','304','305']});
for(const generalFirst of [true,false])test(`global sync remains compatible with a scoped template (generalFirst=${generalFirst})`,async()=>{
 const temp=await testDatabase(),db=temp.db,owner=randomUUID();
 try{
  assert.match(new URL(temp.url).pathname,/^\/codex_ingest_[a-f0-9]{12}$/);
  await sql`INSERT INTO app_users(id,login,password_hash,account_role) VALUES(${owner},'synthetic-owner',repeat('x',40),'owner')`.execute(db);
  for(let i=1;i<=5;i++){
   await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(${4000+i},'Synthetic',${300+i})`.execute(db);
   await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
    VALUES(${4000+i},'opendota',${String(300+i)},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
  }
  const first=fixture();if(!generalFirst){first.revision=0;first.confirmedAt=null;first.roles=null;}
  await receive(db,null,first);
  const binding=await new RosterCatalogueRepository(db).latest(owner,'101'),templates=new LineupTemplateRepository(db);
  const general=(await templates.report(binding.teamId)).current;
  const scope={tournamentId:'123',providerTeamId:'101',bindingRevision:binding.revision};
  const scoped=await templates.save(owner,binding.teamId,{requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,scope,
   lineup:binding.players.map((p,i)=>({playerId:p.playerId,rolePos:i+1}))});
  const local={...first,boundAt:binding.recordedAt,revision:general?.revision??0,confirmedAt:general?.confirmedAt??null};
  const incoming={...local,revision:local.revision+1,confirmedAt:new Date().toISOString(),roles:fixture().roles.toReversed()};
  let failure=null;
  try{await receive(db,local,incoming);}catch(error){failure=error;}
  const after=(await templates.report(binding.teamId)).current,scopedAfter=(await templates.report(binding.teamId,scope)).current;
  observations.push({generalFirst,generalRevisionBefore:general?.revision??0,scopedRevision:scoped.revision,
   attemptedNextGlobalRevision:scoped.revision+1,error:failure?.message??null,generalRevisionAfter:after?.revision??0,scopedUnchanged:JSON.stringify(scopedAfter)===JSON.stringify(scoped)});
  await writeFile(output,JSON.stringify(observations,null,2)+'\n');
  assert.equal(failure,null,'A valid peer role update must not roll back because another scope used a revision');
  assert.equal(after.revision,scoped.revision+1);assert.deepEqual(scopedAfter,scoped);
 }finally{await temp.close();}
});

test('peer receipt and a scoped owner save use a compatible lock order',{timeout:90000},async()=>{
 const temp=await testDatabase(),db=temp.db,owner=randomUUID();
 let releasePeer;
 const gate=new Promise(resolve=>{releasePeer=resolve;});
 const running=[];
 try{
  await sql`INSERT INTO app_users(id,login,password_hash,account_role) VALUES(${owner},'synthetic-owner',repeat('x',40),'owner')`.execute(db);
  for(let i=1;i<=5;i++){
   await sql`INSERT INTO players(id,nickname,opendota_account_id) VALUES(${4000+i},'Synthetic',${300+i})`.execute(db);
   await sql`INSERT INTO player_external_accounts(player_id,provider,external_account_id,link_status,evidence_ref,verified_at,observed_at)
    VALUES(${4000+i},'opendota',${String(300+i)},'verified','synthetic',now()-interval '1 hour',now()-interval '1 hour')`.execute(db);
  }
  await receive(db,null,fixture());
  const binding=await new RosterCatalogueRepository(db).latest(owner,'101');
  const current=(await new LineupTemplateRepository(db).report(binding.teamId)).current;
  const local={...fixture(),boundAt:binding.recordedAt,confirmedAt:current.confirmedAt,revision:current.revision};
  function afterLock(value,wait){
   let signal;const reached=new Promise(resolve=>{signal=resolve;}),queries=new Set();let hit=false;
   return {reached,plugin:{transformQuery(args){
    if(JSON.stringify(args.node).includes(value)&&JSON.stringify(args.node).includes('pg_advisory_xact_lock'))queries.add(args.queryId);
    return args.node;
   },async transformResult(args){
    if(queries.delete(args.queryId)&&!hit){hit=true;signal();if(wait)await wait;}
    return args.result;
   }}};
  }
  const peer=afterLock('catalogue-binding:'+owner+':101',gate),scoped=afterLock('lineup-template-team:'+binding.teamId);
  const outcome=p=>p.then(()=>({ok:true}),e=>({ok:false,code:e.code??null,message:e.message}));
  running.push(outcome(receive(db.withPlugin(peer.plugin),local,{...local,roles:local.roles.toReversed()})));
  const bounded=async p=>{let timer;try{await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('test_lock_barrier_timeout')),10000);})]);}finally{clearTimeout(timer);}};
  await bounded(peer.reached);
  running.push(outcome(new LineupTemplateRepository(db.withPlugin(scoped.plugin)).save(owner,binding.teamId,{
   requestId:randomUUID(),expectedRevision:0,confirmedByOwner:true,scope:{tournamentId:'123',providerTeamId:'101',bindingRevision:1},
   lineup:binding.players.map((p,i)=>({playerId:p.playerId,rolePos:i+1}))})));
  await bounded(scoped.reached);releasePeer();
  const outcomes=await Promise.all(running);
  observations.push({case:'parallel_peer_and_scoped_save',outcomes});
  await writeFile(output,JSON.stringify(observations,null,2)+'\n');
  assert.ok(outcomes.every(r=>r.ok),'Independent general/scoped writes must not deadlock: '+JSON.stringify(outcomes));
 }finally{releasePeer();await Promise.all(running);await temp.close();}
});
