import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../../packages/db/dist/index.js';
import {sharedSteamLookup,sharedSteamProgress,sharedSteamSnapshot,steamScope} from '../../../../apps/api/dist/modules/upcoming/recent-fives.js';
import {cycle,targets} from './cycle.mjs';

const hash=text=>createHash('sha256').update(text).digest('hex');
const now=new Date(Date.now()-10000),time=now.toISOString();
const roster=JSON.stringify({data:[{providerTeamId:'51',name:'Mock Team',
 players:['Carry','Mid','Off','Four','Five'].map((name,i)=>({name,providerPlayerId:String(i+1)}))}],
 source:{provider:'pandascore',adapterVersion:'test',endpoint:'/tournaments/1/rosters',fetchedAt:time,knownAt:null,
 payloadSha256:'c'.repeat(64),attempts:1,rateLimitRemaining:null}});
const r={stage:'1',teams:['51'],body:roster,digest:hash(roster),fetched_at:now};
const scope=steamScope('1',JSON.parse(roster).data[0]);
const receipt=(count=2)=>{
 const body=JSON.stringify({leagueId:'2',leagueName:'Mock',tournamentId:'1',checkedAt:time,
  grid:{fetchedAt:time,payloadSha256:'a'.repeat(64)},maps:Array.from({length:count},(_,i)=>({
   mapId:String(90+i),status:'ready',startedAt:new Date(+now-3600000*(i+1)).toISOString(),
   source:{provider:'valve',scope:'roster_review_only',leagueId:'2',seriesId:'5',fixtureId:'6',fetchedAt:time,payloadSha256:'b'.repeat(64)},
   sides:['radiant','dire'].map((side,j)=>({side,externalTeamId:String(51+j),name:j?'Mock Team Academy':'mock-team',
    players:Array.from({length:5},(_,k)=>({accountId:String(200+j*20+k),heroId:String(1+5*j+k),name:null,persona:null}))}))
  }))});
 return {body,digest:hash(body),stage:'1',league_id:'2',checked:now};
};
const links=[{player:'1',account:'200'},{player:'5',account:'204'}];

test('verified side only, registered names, repeat evidence, no linked accounts',()=>{
 const rows=targets([r,r],[receipt(),receipt()],links,time);
 assert.deepEqual([...rows.keys()],['201','202','203']);
 assert.deepEqual([...rows.get('201').get(scope).roster],['mid','off','four']);
 assert.equal(rows.get('201').size,1);
 assert.equal(targets([r],[receipt(1),receipt(1)],links,time).size,0);
 assert.equal(targets([{...r,teams:[]}],[receipt()],links,time).size,0);
 assert.throws(()=>targets([{...r,stage:'2'}],[receipt()],links,time),/invalid_stage/);
 assert.throws(()=>targets([r],[{...receipt(),digest:'x'}],links,time),/invalid_cache/);
});

test('database queue survives restart, shares exact matches only, observes retry and expiry',async()=>{
 const url=new URL(process.env.DATABASE_URL);
 assert.ok(['127.0.0.1','localhost'].includes(url.hostname));
 const admin=createDatabase(url.href),name='prep_trial_'+randomBytes(8).toString('hex');
 let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
  url.pathname='/'+name;
  url.searchParams.set('options','-csearch_path=steam_aliases');
  db=createDatabase(url.href);
  const exec=text=>sql.raw(text).execute(db);
  const ddl=await readFile(new URL('install.sql',import.meta.url),'utf8');
  const migration=await readFile('packages/db/migrations/007_idempotent_ingestion.sql','utf8');
  await exec(migration.match(/CREATE TABLE provider_quotas [^;]+;/)[0].replace('TABLE provider_quotas','TABLE public.provider_quotas'));
  assert.equal(await sharedSteamLookup(db,['201'],['Mid'],time),undefined);
  await exec(ddl.slice(ddl.indexOf('CREATE SCHEMA'),ddl.indexOf('-- Include')));
  const missingView=await sharedSteamLookup(db,['201'],['Mid'],time);
  assert.deepEqual(await missingView.lookup(['201']),[]);
  await exec(`CREATE TABLE rosters(stage text,body text,digest text,fetched_at timestamptz,teams text[]);
   CREATE TABLE linked(player text,account text);
   CREATE TABLE schedule(page integer,body text,digest text,fetched_at timestamptz);
   CREATE TABLE receipts(stage text,league_id text,body text,digest text,checked timestamptz);
   INSERT INTO linked VALUES('1','200'),('5','204');`);
  await exec(ddl.slice(ddl.indexOf('CREATE TABLE steam_aliases.provider'),ddl.indexOf('REVOKE ALL ON ALL TABLES')));
  const status=()=>sharedSteamProgress(db,scope,['201','202','203']);
  assert.equal(await status(),undefined);
  const progress=await readFile(new URL('progress.sql',import.meta.url),'utf8');
  await exec(progress.slice(progress.indexOf('CREATE TABLE'),progress.indexOf('REVOKE ALL')));
  await sql`INSERT INTO rosters VALUES('1',${roster},${r.digest},${now},ARRAY['51'])`.execute(db);
  const other=roster.replace('/1/','/2/').replace('Mid','Another');
  const otherScope=steamScope('2',JSON.parse(other).data[0]);
  await sql`INSERT INTO rosters VALUES('2',${other},${hash(other)},${now},ARRAY['51'])`.execute(db);
  const m=receipt();
  await sql`INSERT INTO receipts VALUES('1','2',${m.body},${m.digest},${now})`.execute(db);
  const calls=[];
  const request=async url=>{
   calls.push(url);
   const response=calls.length===2?new Response(null,{status:429,headers:{'retry-after':'90'}}):
    Response.json(['MID','Other'].map(newname=>({newname,timechanged:'unknown'})));
   Object.defineProperty(response,'url',{value:url});
   return response;
  };
  assert.deepEqual(await cycle(db,{preview:true,request}),{accounts:3,due:3,status:'preview',scheduled:0,priority:'unscheduled'});
  assert.equal(await status(),undefined);
  assert.deepEqual(await cycle(db,{request}),{accounts:3,due:2,status:'checked',matched:1,priority:'unscheduled'});
  assert.deepEqual((await status()).accounts.map(a=>a.state),['matched','queued','queued']);
  assert.equal((await sharedSteamProgress(db,otherScope,['201'])).accounts[0].state,'no_match');
  const update=await sharedSteamSnapshot(db,scope,['201','202'],['Mid','Other','MID']);
  assert.equal(update.aliases.length,1);
  assert.equal(update.aliases[0].accountId,'201');
  assert.equal(update.aliases[0].observedAt,update.progress.accounts[0].at);
  assert.deepEqual((await sharedSteamSnapshot(db,otherScope,['201'],['Mid'])).aliases,[]);
  assert.deepEqual((await sharedSteamSnapshot(db,scope,['202'],['Mid'])).aliases,[]);
  assert.equal(await sharedSteamProgress(db,otherScope,['205']),undefined);
  await db.destroy();db=createDatabase(url.href);
  assert.equal((await cycle(db,{request})).status,'limited');
  const view=async()=>sharedSteamLookup(db,['201'],['Mid','Other'],new Date().toISOString());
  assert.deepEqual((await (await view()).lookup(['201']))[0].names,['Mid']);
  assert.deepEqual(await (await view()).lookup(['202']),[]);
  assert.equal((await exec('SELECT count(*) AS n FROM public.provider_quotas')).rows[0].n,'0');
  await exec("UPDATE provider_quotas SET next_request_at=now()");
  assert.equal((await cycle(db,{request})).status,'retry');
  assert.equal((await status()).accounts[1].state,'retry');
  assert.equal((await status()).pause.reason,'provider');
  assert.equal((await cycle(db,{request})).period,'cooldown');
  assert.equal(calls.length,2);
  assert.notEqual(calls[0],calls[1]);
  await exec("UPDATE provider_quotas SET blocked_until=now(),next_request_at=now()");
  assert.equal((await cycle(db,{request})).due,0);
  assert.equal((await cycle(db,{request})).status,'waiting');
  assert.equal(new Set(calls).size,3);
  await exec("UPDATE provider_quotas SET day_used=80");
  assert.equal((await status()).pause.reason,'day');
  await exec("UPDATE provider_quotas SET month_used=1600");
  assert.equal((await status()).pause.reason,'month');
  await exec("UPDATE checks SET checked_queries='{}',matched_queries='{}'");
  assert.equal((await status()).accounts[0].state,'refresh');
  await exec("UPDATE inventory SET planned_at=now()-interval '5 minutes'");
  assert.deepEqual(await status(),{status:'unavailable'});
  await exec("UPDATE checks SET checked_at=now()-interval '25 hours',retry_at=now()");
  assert.deepEqual(await (await view()).lookup(['201']),[]);
  // The academy has higher IDs but the next game. The fifth paid request
  // must still advance the other side, even after a restart.
  const academy=other.replace('Mock Team','Mock Team Academy');
  await sql`UPDATE rosters SET body=${academy},digest=${hash(academy)} WHERE stage='2'`.execute(db);
  const page=JSON.stringify({data:[{providerMatchId:'7',name:null,status:'not_started',
   scheduledAt:new Date(+now+3600000).toISOString(),tournament:{providerTournamentId:'2',name:null},
   league:{providerLeagueId:'2',name:null},eventSeries:null,seriesBestOf:3,opponents:[{providerTeamId:'51',name:null}]}],
   source:{...JSON.parse(other).source,endpoint:'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20'}});
  await sql`INSERT INTO schedule VALUES(1,${page},${hash(page)},${now})`.execute(db);
  await exec("UPDATE provider_quotas SET day_used=3,month_used=3,next_request_at=now()");
  const fourth=await cycle(db,{request});
  assert.equal(fourth.priority,'upcoming');
  assert.ok(calls.at(-1).includes(String(76561197960265728n+220n)));
  await db.destroy();db=createDatabase(url.href);
  await exec("UPDATE provider_quotas SET next_request_at=now()");
  assert.equal((await cycle(db,{request})).priority,'unscheduled');
  assert.ok(calls.at(-1).includes(String(76561197960265728n+201n)));
 }finally{
  if(db){await db.destroy();await sql`DROP DATABASE ${sql.id(name)}`.execute(admin);}
  await admin.destroy();
 }
});
