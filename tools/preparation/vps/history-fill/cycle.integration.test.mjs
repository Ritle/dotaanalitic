import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../../packages/db/dist/index.js';
import {OpenDotaClient} from '../../../../packages/ingestion/dist/index.js';
import {fill} from './cycle.mjs';

const fives=[{accounts:['1001','1002','1003','1004','1005'],needs_roles:true}];
const start=Math.floor(Date.now()/1000)-3600;
const rows=['9001','9002','9003','9004'].flatMap(id=>fives[0].accounts.map((account_id,i)=>({
  match_id:id,account_id,start_time:start,leagueid:'2',player_slot:i,tier:'professional'
})));
function mock(requests){
  return new OpenDotaClient({maxRequests:6,attempts:1},{sleep:async()=>{},fetch:async(url)=>{
    requests.push(url.pathname);
    if(url.pathname==='/api/explorer'){
      assert.doesNotMatch(url.searchParams.get('sql'),/radiant_win|score|kills|gold_per_min/);
      return Response.json({err:null,rows});
    }
    if(url.pathname==='/api/leagues')return Response.json([{leagueid:2,tier:'professional'}]);
    if(url.pathname==='/api/heroes')return Response.json(Array.from({length:10},(_,i)=>({id:i+1,name:'synthetic',localized_name:'synthetic'})));
    const id=url.pathname.split('/').at(-1);
    return Response.json({match_id:id,leagueid:'2',start_time:start,duration:60,radiant_win:true,lobby_type:1,
      radiant_team_id:'11',dire_team_id:'12',chat:[{text:'never-persist'}],
      players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:128+i-5,
        account_id:id==='9002'&&i===0?'9999':String(1001+i),hero_id:i+1,lane_role:[1,2,3,3,1][i%5],gold_per_min:800-i*30}))});
  }});
}
test('index has bounded numeric inputs and disallows outcome columns in returned rows',async()=>{
  const cutoff=new Date().toISOString();
  assert.throws(()=>mock([]).getProHistoryIndex(['1; SELECT 1'],cutoff));
  assert.throws(()=>mock([]).getProHistoryIndex(['1','1'],cutoff));
  const client=new OpenDotaClient({attempts:1},{fetch:async()=>Response.json({err:null,rows:[{...rows[0],radiant_win:true}]})});
  await assert.rejects(client.getProHistoryIndex(['1001'],cutoff),{code:'source_schema_invalid'});
});
test('index caches missing approvals, retrieves each newly allowed pro map once and rejects wrong slots',async()=>{
  const base=process.env.TEST_DATABASE_URL;assert(base);
  const admin=createDatabase(base),name='codex_descriptive_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;
  let db,created=false;
  try{
    await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);created=true;db=createDatabase(url.href);
    for(const file of ['../../../research/descriptive-vps/schema.sql','../../../research/descriptive-vps/feed-schema.sql','schema.sql'])
      await sql.raw(await readFile(new URL(file,import.meta.url),'utf8')).execute(db);
    const calls=[];
    const one=await fill(db,fives,mock(calls));
    assert.equal(one.found,4);assert.equal(one.awaitingExposure,4);assert.deepEqual(calls,['/api/explorer']);
    assert.equal((await fill(db,fives,mock(calls))).requests,0);
    await sql`INSERT INTO descriptive_feed_exposures VALUES(repeat('a',64),now(),2)`.execute(db);
    await sql`INSERT INTO descriptive_feed_allowed_maps VALUES(9001,repeat('a',64)),(9002,repeat('a',64))`.execute(db);
    const second=await fill(db,fives,mock(calls));
    assert.equal(second.imported,1);assert.equal(second.invalid,1);assert.equal(second.awaitingExposure,2);
    assert.deepEqual(calls,['/api/explorer','/api/leagues','/api/heroes','/api/matches/9001','/api/matches/9002']);
    const again=await fill(db,fives,mock(calls));
    assert.equal(again.requests,0);assert.equal(again.existing,1);
    const stored=(await sql`SELECT canonical_match_id,source_payload FROM provider_ingest_receipts`.execute(db)).rows;
    assert.equal(stored.length,1);assert.equal(stored[0].canonical_match_id,'9001');
    assert.equal(stored[0].source_payload.players[0].lane_role,1);
    assert(!JSON.stringify(stored).includes('never-persist'));
    assert.equal((await sql`SELECT count(*)::int AS n FROM match_players`.execute(db)).rows[0].n,10);
    await assert.rejects(fill(admin,fives,mock([])),/wrong_destination/);
  }finally{
    await db?.destroy();if(created)await sql`DROP DATABASE ${sql.id(name)}`.execute(admin);await admin.destroy();
  }
});
