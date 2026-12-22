import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../../packages/db/dist/index.js';
import {ArchiveEvidenceClient} from '../../../../packages/ingestion/dist/index.js';
import {ValveRosterListSchema} from '../../../../packages/contracts/dist/index.js';
import {collectValve} from './valve-cycle.mjs';

test('Valve resumes a bounded season, respects cooldown and yields to OpenDota per active stage',async()=>{
 const base=process.env.DATABASE_URL;assert(base);
 const name='prep_trial_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;
 const admin=createDatabase(base);let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
  db=createDatabase(url.href);
  const exec=text=>sql.raw(text).execute(db);
  await exec(`CREATE SCHEMA tournament_maps;
   SET search_path=tournament_maps,public;
   CREATE TABLE tournament_maps.active(stage text,league text,edition text,league_key text,edition_id text);
   CREATE TABLE tournament_maps.primary_rows(stage text,league_id text,checked timestamptz,body text,digest text);
   CREATE VIEW tournament_maps.available AS SELECT * FROM tournament_maps.primary_rows;
   INSERT INTO tournament_maps.active SELECT s,'Esports Pro Circuit','Season 5 2026','5576','11314' FROM unnest(ARRAY['71','72']) s;
   CREATE TABLE tournament_maps.fixtures AS SELECT '45' fixture,league_key,edition_id,league,edition,
    to_char((now()-interval '3 hours') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') scheduled,
    '3' format,'A' first_name,'B' second_name,'81' first_id,'82' second_id,now()-interval '1 day' fetched_at
    FROM tournament_maps.active LIMIT 1;`);
  const ddl=await readFile(new URL('valve.sql',import.meta.url),'utf8');
  await exec(ddl.slice(ddl.indexOf('CREATE TABLE'),ddl.indexOf('REVOKE ALL')));
  const start=Math.floor(Date.now()/1000)-10800,requests=[];
  let limited=false;
  const client=maxRequests=>new ArchiveEvidenceClient({maxRequests,sleep:async()=>{},raw:async url=>{
   const id=url.searchParams.get('match_id');requests.push(id??'grid');
   if(limited)return {status:429,headers:{'retry-after':'5400'},bytes:Buffer.alloc(0)};
   const data=id?{match_id:id,start_time:start+(Number(id)-10)*3600,
    tourney:{league_id:20212,radiant_team_id:51,dire_team_id:52,radiant_team_name:'A',dire_team_name:'B'},
    players:Array.from({length:10},(_,i)=>({player_slot:i<5?i:i+123,account_id:301+i,hero_id:i+1,team_number:i<5?0:1}))}:
    {info:{league_id:20212},series_infos:[{series_id:500,team_id_1:51,team_id_2:52,start_time:start,match_ids:[10,11]}]};
   return {status:200,headers:{},bytes:Buffer.from(JSON.stringify(data))};
  }});
  const read=async()=> (await sql`SELECT stage,body FROM tournament_maps.available ORDER BY stage`.execute(db)).rows;
  assert.equal((await collectValve(db,client(2))).status,'partial');
  assert.deepEqual(await read(),[]);
  const second=await collectValve(db,client(2));
  assert.equal(second.status,'checked');
  assert.equal(second.maps,2);
  assert.deepEqual(requests,['grid','10','11']);
  assert.deepEqual((await read()).map(r=>ValveRosterListSchema.parse(JSON.parse(r.body)).tournamentId),['71','72']);
  assert.equal((await collectValve(db,client(2))).status,'waiting');
  await exec(`INSERT INTO tournament_maps.primary_rows VALUES ('71','5',now(),'{"maps":[{}]}','test'),('72','5',now(),'{"maps":[]}','test')`);
  assert.deepEqual((await read()).map(r=>JSON.parse(r.body).maps.length),[1,2]);
  assert.equal((await collectValve(db,client(2))).status,'waiting');
  await exec("UPDATE tournament_maps.primary_rows SET body='{\"maps\":[]}' WHERE stage='71'");
  assert.deepEqual((await read()).map(r=>JSON.parse(r.body).maps.length),[2,2]);
  await exec("UPDATE tournament_maps.primary_rows SET body='{\"maps\":[{}]}' WHERE stage='71'");
  await exec("UPDATE tournament_maps.active SET edition_id='other' WHERE stage='72'");
  assert.deepEqual((await read()).map(r=>r.stage),['71']);
  assert.equal((await collectValve(db,client(2))).status,'idle');
  assert.equal(requests.length,3);
  await exec("UPDATE tournament_maps.active SET edition_id='11314'; UPDATE tournament_maps.valve_state SET grid=NULL,retry_at=now()");
  limited=true;
  const fail=await collectValve(db,client(2));
  assert.equal(fail.status,'deferred');
  assert(Date.parse(fail.retryAt)>Date.now()+5300000);
  assert.equal((await collectValve(db,client(2))).status,'waiting');
  assert.equal(requests.length,4);
  limited=false;
  await exec("UPDATE tournament_maps.valve_state SET retry_at=now()");
  assert.equal((await collectValve(db,client(2))).maps,2);
  assert.deepEqual(requests.slice(3),['grid','grid']);
  await exec(`UPDATE tournament_maps.valve_lists SET checked=now()+interval '1 minute'`);
  assert.deepEqual((await read()).map(r=>r.stage),['71']);
  const undo=await readFile(new URL('valve-rollback.sql',import.meta.url),'utf8');
  await exec(undo.slice(undo.indexOf('DROP VIEW'),undo.indexOf('REVOKE SELECT')));
  assert.deepEqual((await read()).map(r=>JSON.parse(r.body).maps.length),[1,0]);
 }finally{
  if(db){await db.destroy();await sql`DROP DATABASE ${sql.id(name)}`.execute(admin);}
  await admin.destroy();
 }
});
