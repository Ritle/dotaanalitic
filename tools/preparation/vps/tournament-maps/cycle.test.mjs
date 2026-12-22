import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../../packages/db/dist/index.js';
import {OpenDotaClient} from '../../../../packages/ingestion/dist/index.js';
import {collect,resolveStages,project} from './cycle.mjs';

const stage={stage:'71',league:'Test League',edition:'#4 2026'};
const league={leagueid:'900',name:'Test League #4',tier:'professional'};
test('league matching requires a unique edition and never assumes that a shared name is the current event',()=>{
 const now=new Date('2026-10-21T00:00:00Z');
 const lookup=(s,entries)=>resolveStages(s,entries,now).map(m=>m.id);
 assert.deepEqual(lookup([stage],[league]),['900']);
 assert.deepEqual(lookup([stage],[league,{...league,leagueid:'901'}]),[]);
 assert.deepEqual(lookup([stage],[{...league,tier:'excluded'}]),[]);
 assert.deepEqual(lookup([stage],[{...league,name:'Test League #3'}]),[]);
 for(const edition of ['#4 2025','','Playoffs','2026'])assert.deepEqual(lookup([{...stage,edition}],[league]),[]);
 assert.deepEqual(lookup([{...stage,edition:'Season 4 2026'}],[{...league,name:'Test League Season 4'}]),['900']);
});

const now=new Date(),start_time=Math.floor(+now/1000)-7200;
const slots=Array.from({length:10},(_,i)=>({match_id:'9012',leagueid:'900',start_time,
 radiant_team_id:'501',dire_team_id:'502',radiant_name:'Team A',dire_name:'Team B',
 player_slot:i<5?i:123+i,account_id:String(200+i),hero_id:i+1,name:null})).reverse();
const mock=(rows,calls=[])=>new OpenDotaClient({maxRequests:2,attempts:1},{sleep:async()=>{},fetch:async url=>{
 calls.push(url.href);
 if(url.pathname==='/api/leagues')return Response.json([league]);
 if(rows===null)return new Response('',{status:429,headers:{'retry-after':'6500'}});
 return Response.json({rows,rowCount:rows.length,err:null});
}});
test('single request projects only complete sides, without results, and rejects conflicting or reused maps',async()=>{
 const get=rows=>mock(rows).getTournamentMapRosters('900',[],now.toISOString());
 const obs=await get(slots);
 const one=project(obs,'900',[],now);
 assert.equal(one.maps[0].sides[0].players[0].accountId,'200');
 assert.equal(one.maps[0].sides[1].players[0].accountId,'205');
 assert.doesNotMatch(JSON.stringify(one),/radiant_win|duration|score|kills/);
 assert.throws(()=>project(obs,'900',['9012'],now));
 assert.throws(()=>project({...obs,rawBody:'{}'},'900',[],now));
 assert.equal(project(await get(slots.slice(1)),'900',[],now).maps[0].sides[1].players,undefined);
 const bad=await get(slots.map((s,i)=>i?s:{...s,dire_team_id:'504'}));
 assert.throws(()=>project(bad,'900',[],now));
 await assert.rejects(get(slots.map(s=>({...s,leagueid:'901'}))),{code:'source_schema_invalid'});
 assert.throws(()=>mock([]).getTournamentMapRosters('900',["123')"],now.toISOString()));
});

test('one cache per league, repeat suppression, failed refresh, expiry and stage isolation',async()=>{
 const base=process.env.DATABASE_URL;assert(base);
 const name='prep_trial_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;
 const admin=createDatabase(base);let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
  db=createDatabase(url.href);
  await sql.raw(`CREATE SCHEMA schedule_feed;CREATE SCHEMA preparation_authority;
   CREATE TABLE schedule_feed.pages(id int,snapshot_text text);
   CREATE TABLE preparation_authority.extra_pages(id int,body text);
   CREATE TABLE preparation_authority.stage_scope(stage bigint,schedule_id int,extra_id int,watch_until timestamptz,failure text);
   INSERT INTO preparation_authority.stage_scope VALUES(71,1,NULL,now()+interval '1 day',NULL),(72,1,NULL,now()+interval '1 day',NULL);
  `).execute(db);
  const page={data:['71','72'].map(providerTournamentId=>({tournament:{providerTournamentId},league:{name:stage.league},eventSeries:{name:'#4'}}))};
  await sql`INSERT INTO schedule_feed.pages VALUES(1,${JSON.stringify(page)})`.execute(db);
  const ddl=await readFile(new URL('install.sql',import.meta.url),'utf8');
  await sql.raw(ddl.slice(ddl.indexOf('CREATE SCHEMA'),ddl.indexOf('GRANT USAGE'))).execute(db);
  const calls=[];
  assert.equal((await collect(db,mock(slots,calls))).maps,1);
  assert.equal((await collect(db,mock([],calls))).status,'idle');
  assert.equal(calls.length,2);
  const read=async()=> (await sql`SELECT stage FROM tournament_maps.available ORDER BY stage`.execute(db)).rows.map(x=>x.stage);
  assert.deepEqual(await read(),['71','72']);
  await sql`UPDATE preparation_authority.stage_scope SET failure='unavailable' WHERE stage=72`.execute(db);
  assert.deepEqual(await read(),['71']);
  const age=async()=>{
   const [r]=(await sql`SELECT body FROM tournament_maps.cache`.execute(db)).rows;
   const body=JSON.parse(r.body);
   body.checkedAt=new Date(+now-3600000).toISOString();
   body.maps[0].source.fetchedAt=body.checkedAt;
   await sql`UPDATE tournament_maps.cache SET checked=${body.checkedAt},body=${JSON.stringify(body)},
     digest=encode(sha256(convert_to(${JSON.stringify(body)},'UTF8')),'hex')`.execute(db);
  };
  await age();
  assert.equal((await collect(db,mock([],calls))).maps,1);
  assert.match(new URL(calls.at(-1)).searchParams.get('sql'),/NOT IN \(9012\)/);
  await age();
  assert.equal((await collect(db,mock(null,calls))).status,'deferred');
  assert.equal((await collect(db,mock([],calls))).status,'idle');
  assert.deepEqual(await read(),['71']);
  await sql`UPDATE tournament_maps.cache SET checked=now()-interval '7 hours'`.execute(db);
  assert.deepEqual(await read(),[]);
 }finally{
  if(db){await db.destroy();await sql`DROP DATABASE ${sql.id(name)}`.execute(admin);}
  await admin.destroy();
 }
});
