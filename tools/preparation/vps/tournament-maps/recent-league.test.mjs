import test from 'node:test';
import assert from 'node:assert/strict';
import {RecentLeagueListSchema,TournamentReviewListSchema} from '../../../../packages/contracts/dist/index.js';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../../packages/db/dist/index.js';
import {ArchiveEvidenceClient} from '../../../../packages/ingestion/dist/index.js';
import {collectValveSources,sea} from './recent-league.mjs';

async function trial(run){
 const base=process.env.DATABASE_URL;
 const name='prep_trial_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;
 const admin=createDatabase(base);let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
  db=createDatabase(url.href);
  const exec=text=>sql.raw(text).execute(db);
  await exec(`CREATE SCHEMA tournament_maps;
   CREATE TABLE tournament_maps.active(stage text,league text,edition text,league_key text,edition_id text);
   CREATE TABLE tournament_maps.primary_rows(stage text,league_id text,checked timestamptz,body text,digest text);
   CREATE VIEW tournament_maps.available AS SELECT * FROM tournament_maps.primary_rows;`);
  const ddl=await readFile(new URL('valve.sql',import.meta.url),'utf8');
  await exec(ddl.slice(ddl.indexOf('CREATE TABLE'),ddl.indexOf('REVOKE ALL')));
  const view=await readFile(new URL('recent-leagues.sql',import.meta.url),'utf8');
  await run(db,exec,view.slice(view.indexOf('CREATE OR REPLACE VIEW'),view.indexOf('REVOKE ALL')));
 }finally{
  if(db){await db.destroy();await sql`DROP DATABASE ${sql.id(name)}`.execute(admin);}
  await admin.destroy();
 }
}

test('Valve recent league resumes in budget, isolates invalid maps, respects Retry-After and never creates a stage',async()=>{
 await trial(async(db,exec,view)=>{
  const start=Math.floor(Date.now()/1000)-10800,requests=[];
  const route={...sea,startsAt:new Date((start-60)*1000).toISOString(),endsAt:new Date((start+36000)*1000).toISOString()};
  const series=(series_id,team_id_1,start_time,match_ids)=>({series_id,team_id_1,team_id_2:52,start_time,match_ids});
  const games=[series(99,51,start-86400,[9]),series(100,51,start,[10]),series(101,53,start+1000,[11,12,13,14])];
  let limited=true;
  const collect=budget=>collectValveSources(db,new ArchiveEvidenceClient({maxRequests:budget,sleep:async()=>{},raw:async url=>{
   const id=url.searchParams.get('match_id');requests.push(id??'grid');
   if(id==='12'&&limited)return {status:429,headers:{'retry-after':'5400'},bytes:Buffer.alloc(0)};
   if(id==='13')return {status:404,headers:{},bytes:Buffer.alloc(0)};
   const data=id?{match_id:id,start_time:start+(Number(id)-10)*1000,duration:id==='14'?0:600,
    tourney:{league_id:20277,radiant_team_id:id==='10'?51:53,dire_team_id:52,radiant_team_name:'A',dire_team_name:'B'},
    players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:i+123,account_id:301+i,hero_id:i+1,team_number:i<5?0:1}))}:
    {info:{league_id:20277},series_infos:games};
   return {status:200,headers:{},bytes:Buffer.from(JSON.stringify(data))};
  }}),route);
  const read=async()=> (await exec('SELECT body FROM tournament_maps.recent_leagues')).rows.map(r=>JSON.parse(r.body));
  assert.equal((await collect(2)).recent,undefined);
  assert.deepEqual(requests,[]);
  assert(view.includes(sea.startsAt)&&view.includes(sea.endsAt));
  await exec(view.replace(sea.startsAt,route.startsAt).replace(sea.endsAt,route.endsAt));
  const first=await collect(2);
  assert.equal(first.recent.status,'partial');
  assert.equal(first.recent.remaining,4);
  assert.equal((await read())[0].maps.length,1);
  const failure=await collect(4);
  assert.equal(failure.recent.status,'deferred');
  assert(Date.parse(failure.recent.retryAt)>Date.now()+5300000);
  assert.equal((await collect(4)).valve.status,'waiting');
  assert.deepEqual(requests,['grid','11','12']);
  await exec('UPDATE tournament_maps.valve_state SET retry_at=now()');
  limited=false;
  const next=await collect(4);
  assert.equal(next.recent.rejected,2);
  assert.equal(next.recent.maps,3);
  assert.equal(next.recent.remaining,0);
  const [list]=await read();
  assert(RecentLeagueListSchema.safeParse(list).success);
  assert(!TournamentReviewListSchema.safeParse(list).success);
  assert.deepEqual(list.maps.map(m=>m.mapId),['11','12','10']);
  assert(list.maps.every(m=>!('fixtureId' in m.source)));
  assert.deepEqual((await exec('SELECT * FROM tournament_maps.available')).rows,[]);
  assert.equal((await collect(4)).requests,0);
  assert.deepEqual(requests,['grid','11','12','12','13','14','10']);
  await exec(`UPDATE tournament_maps.valve_state SET grid=jsonb_set(grid,'{review,digest}','"broken"')`);
  assert.deepEqual(await read(),[]);
  await exec(`UPDATE tournament_maps.valve_state SET grid=jsonb_set(grid,'{series}',(grid->'series')||(grid->'series'))`);
  assert.equal((await collect(4)).recent.reason,'invalid_evidence');
  assert.deepEqual(await read(),[]);
  const undo=await readFile(new URL('recent-leagues-rollback.sql',import.meta.url),'utf8');
  await exec(undo.slice(undo.indexOf('DROP VIEW'),undo.indexOf('COMMIT')));
  assert.equal((await collect(4)).recent,undefined);
 });
});
