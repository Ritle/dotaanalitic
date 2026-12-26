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
function mock(requests,{unavailable=[]}={}){
  return new OpenDotaClient({maxRequests:6,attempts:1},{sleep:async()=>{},fetch:async(url)=>{
    requests.push(url.pathname);
    if(url.pathname==='/api/explorer'){
      assert.doesNotMatch(url.searchParams.get('sql'),/radiant_win|score|kills|gold_per_min/);
      return Response.json({err:null,rows});
    }
    if(url.pathname==='/api/leagues')return Response.json([{leagueid:2,tier:'professional'}]);
    if(url.pathname==='/api/heroes')return Response.json(Array.from({length:10},(_,i)=>({id:i+1,name:'synthetic',localized_name:'synthetic'})));
    const id=url.pathname.split('/').at(-1);
    if(unavailable.includes(id))return new Response('',{status:503});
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

test('private intake collects without exposure, hides outcomes and releases cached maps after admission',async()=>{
  const base=process.env.TEST_DATABASE_URL;assert(base);
  const admin=createDatabase(base),suffix=randomBytes(8).toString('hex'),name='codex_descriptive_'+suffix;
  const reader='intake_reader_'+suffix,writer='intake_writer_'+suffix,url=new URL(base);url.pathname='/'+name;
  let db,created=false,roles=false;
  try{
    await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);created=true;db=createDatabase(url.href);
    for(const file of ['../../../research/descriptive-vps/schema.sql','../../../research/descriptive-vps/feed-schema.sql','schema.sql','intake-schema.sql'])
      await sql.raw(await readFile(new URL(file,import.meta.url),'utf8')).execute(db);
    await sql`CREATE ROLE ${sql.id(reader)} NOLOGIN`.execute(admin);
    await sql`CREATE ROLE ${sql.id(writer)} NOLOGIN`.execute(admin);roles=true;
    await sql`GRANT USAGE ON SCHEMA public TO ${sql.id(reader)}`.execute(db);
    await sql`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${sql.id(reader)}`.execute(db);
    await sql`GRANT USAGE ON SCHEMA history_intake TO ${sql.id(writer)}`.execute(db);
    await sql`GRANT SELECT,INSERT ON history_intake.maps TO ${sql.id(writer)}`.execute(db);
    await sql`GRANT SELECT,INSERT,UPDATE ON history_intake.attempts TO ${sql.id(writer)}`.execute(db);
    await sql`GRANT USAGE ON SCHEMA public TO ${sql.id(writer)}`.execute(db);
    await sql`GRANT SELECT ON descriptive_archive_control,descriptive_feed_allowed_maps,matches,match_players,provider_ingest_receipts TO ${sql.id(writer)}`.execute(db);
    await sql`GRANT SELECT,INSERT,UPDATE ON history_gap_index,history_gap_attempts,provider_quotas TO ${sql.id(writer)}`.execute(db);
    await sql`GRANT INSERT ON history_gap_cycles,matches,match_players,provider_ingest_receipts TO ${sql.id(writer)}`.execute(db);
    await sql`GRANT USAGE ON SEQUENCE provider_ingest_receipts_id_seq TO ${sql.id(writer)}`.execute(db);
    const calls=[],options={collectUnreleased:true};
    const run=(teams,client=mock(calls))=>db.connection().execute(async connection=>{
      await sql`SET ROLE ${sql.id(writer)}`.execute(connection);
      try{return await fill(connection,teams,client,options);}
      finally{await sql`RESET ROLE`.execute(connection);}
    });
    const one=await run(fives);
    assert.equal(one.collected,2);assert.equal(one.invalid,1);assert.equal(one.imported,0);
    assert.equal(one.storedUnreleased,2);assert.equal(one.awaitingExposure,4);
    assert.equal(one.requests,6);
    const two=await run(fives);
    assert.equal(two.collected,1);assert.equal(two.imported,0);assert.equal(two.storedUnreleased,3);
    const cached=await run(fives);
    assert.equal(cached.requests,0);assert.equal(cached.collected,0);
    await sql`UPDATE history_intake.attempts SET retry_at=now()-interval '1 second' WHERE match_id=9002`.execute(db);
    const failed=await run(fives,mock(calls,{unavailable:['9002']}));
    assert.equal(failed.deferred,1);assert.equal(failed.collected,0);
    const failureCalls=calls.length;
    assert.equal((await run(fives)).requests,0);assert.equal(calls.length,failureCalls);
    const payloads=(await sql`SELECT envelope_text,known_at FROM history_intake.maps`.execute(db)).rows;
    assert.equal(payloads.length,3);assert(payloads.every(x=>x.known_at===null));
    assert(!JSON.stringify(payloads).includes('never-persist'));
    assert(!JSON.stringify(cached).includes('radiant_win'));
    assert.equal((await sql`SELECT count(*)::int AS n FROM matches`.execute(db)).rows[0].n,0);
    await assert.rejects(db.transaction().execute(async tx=>{
      await sql`SET LOCAL ROLE ${sql.id(reader)}`.execute(tx);
      await sql`SELECT * FROM history_intake.maps`.execute(tx);
    }),{code:'42501'});
    await assert.rejects(db.transaction().execute(async tx=>{
      await sql`SET LOCAL ROLE ${sql.id(writer)}`.execute(tx);
      await sql`UPDATE history_intake.maps SET payload_sha256=repeat('a',64)`.execute(tx);
    }),{code:'42501'});
    // Admission changes independently; collection must never manufacture it.
    assert.equal((await sql`SELECT count(*)::int AS n FROM descriptive_feed_allowed_maps`.execute(db)).rows[0].n,0);
    await sql`INSERT INTO descriptive_feed_exposures VALUES(repeat('a',64),now(),1)`.execute(db);
    await sql`INSERT INTO descriptive_feed_allowed_maps VALUES(9001,repeat('a',64))`.execute(db);
    const before=calls.length;
    // The original five may no longer be active. A stored admitted map must still be released.
    const released=await run([]);
    assert.equal(released.released,1);assert.equal(released.imported,1);assert.equal(released.storedUnreleased,2);
    assert.equal(calls.length,before);
    assert.equal((await run([])).imported,0);
    const visible=await db.transaction().execute(async tx=>{
      await sql`SET LOCAL ROLE ${sql.id(reader)}`.execute(tx);
      return (await sql`SELECT id FROM matches`.execute(tx)).rows;
    });
    assert.deepEqual(visible,[{id:'9001'}]);
    const receipt=(await sql`SELECT fetched_at FROM provider_ingest_receipts WHERE canonical_match_id=9001`.execute(db)).rows[0];
    const intake=(await sql`SELECT fetched_at FROM history_intake.maps WHERE match_id=9001`.execute(db)).rows[0];
    assert.equal(receipt.fetched_at.toISOString(),intake.fetched_at.toISOString());
    // Corruption blocks that release without publishing unchecked outcomes.
    await sql`INSERT INTO descriptive_feed_allowed_maps VALUES(9003,repeat('a',64))`.execute(db);
    await sql`UPDATE history_intake.maps SET payload_sha256=repeat('b',64) WHERE match_id=9003`.execute(db);
    // Fixture reset by the test administrator: another missing map is collected in the same cycle.
    await sql`DELETE FROM history_intake.maps WHERE match_id=9004`.execute(db);
    const damaged=await run(fives);
    assert.equal(damaged.releaseInvalid,1);assert.equal(damaged.released,0);
    assert.equal(damaged.collected,1);
    assert.equal((await run([])).releaseInvalid,0);
    assert.equal((await sql`SELECT count(*)::int AS n FROM matches`.execute(db)).rows[0].n,1);
    await sql`GRANT SELECT ON history_intake.maps TO ${sql.id(reader)}`.execute(db);
    const afterDamage=calls.length;
    await assert.rejects(run([]),/unsafe_intake_permissions/);
    assert.equal(calls.length,afterDamage);
    await assert.rejects(fill(db,[],mock(calls),{collectUnreleased:'1'}),/invalid_intake_option/);
  }finally{
    await db?.destroy();if(created)await sql`DROP DATABASE ${sql.id(name)}`.execute(admin);
    if(roles){await sql`DROP ROLE ${sql.id(reader)}`.execute(admin);await sql`DROP ROLE ${sql.id(writer)}`.execute(admin);}
    await admin.destroy();
  }
});
