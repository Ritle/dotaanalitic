import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../../../packages/db/dist/index.js';
import {OpenDotaClient} from '../../../../packages/ingestion/dist/index.js';
import {collect,resolveStages,project,seasonFilter,discoverStages} from './cycle.mjs';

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
const annual={...league,name:'Test League 2026 '};
const season={...stage,edition:'Season 4 2026',league_key:'15',edition_id:'100'};
const when=new Date('2026-12-22T13:00:00Z');
const fixture={...season,fixture:'44',scheduled:'2026-12-22T10:00:00.000Z',
 fetched_at:new Date('2026-12-21T17:00:00Z'),format:'3',first_name:'A',second_name:'Team B',first_id:'11',second_id:'12'};
test('annual title alone is insufficient and multiple editions cannot share an active cache',()=>{
 const resolve=(stages,entries=[annual])=>resolveStages(stages,entries,when);
 assert.deepEqual(resolve([stage]),[]);
 assert.equal(resolve([season])[0].seasonId,'15/100');
 assert.deepEqual(resolve([season],[{...annual,tier:'excluded'}]),[]);
 assert.deepEqual(resolve([season,{...season,stage:'74',edition:'Season 3 2026',edition_id:'99'}]),[]);
 assert.equal(resolve([season,{...season,stage:'74'}]).length,2);
 assert.deepEqual(resolve([season],[annual,{...annual,leagueid:'903'}]),[]);
});

test('season evidence uses both opponents, time, uniqueness and format, and excludes play-in rematches',()=>{
 const [event]=resolveStages([season],[annual],when);
 const lookup=fixtures=>seasonFilter(event,fixtures,when);
 const newer={startedAt:'2026-12-22T09:30:00Z',sides:[{externalTeamId:'51',name:'Team B'},{externalTeamId:'52',name:'Team A'}]};
 const before={...newer,startedAt:'2026-12-22T09:29:59Z'};
 const older={...fixture,edition_id:'99',fixture:'33',scheduled:'2026-12-22T04:00:00.000Z'};
 const filter=lookup([fixture,older]);
 assert.equal(filter.fromAt,'2026-12-22T09:30:00.000Z');
 assert.deepEqual(filter.select([newer,before,{...newer,startedAt:older.scheduled},
  {...newer,startedAt:'2026-12-22T14:30:00Z'},{...newer,sides:[newer.sides[0],{name:'C'}]}]),[newer]);
 assert.deepEqual(lookup([fixture,{...older,scheduled:fixture.scheduled}]).select([newer]),[]);
 assert.deepEqual(lookup([{...fixture,fetched_at:new Date(newer.startedAt)}]).select([newer]),[]);
 assert.deepEqual(filter.select([newer,newer,newer,newer]),[]);
 assert.deepEqual(filter.select([newer,{...newer,sides:[newer.sides[0],{name:'A',externalTeamId:'91'}]}]),[]);
 for(const change of [{format:'2'},{second_name:null},{second_id:'11'},{fetched_at:when},{edition_id:'99'}])
  assert.equal(lookup([{...fixture,...change}]),null);
});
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

const alternate={...league,name:'Different branding',leagueid:'990'};
function schedule(at){
 const teams=['A','B','C','D'];
 return [[0,1],[1,2],[2,3],[3,0]].map(([i,j],k)=>({...fixture,fixture:String(10+k),
  scheduled:new Date(at-k*86400000).toISOString(),fetched_at:new Date(at-5*86400000),
  first_name:teams[i],first_id:String(11+i),second_name:teams[j],second_id:String(11+j)}));
}
const pairRow=f=>({match_id:f.fixture,leagueid:alternate.leagueid,league_name:alternate.name,tier:alternate.tier,
 start_time:Math.floor(Date.parse(f.scheduled)/1000),radiant_name:f.second_name,dire_name:f.first_name,
 radiant_team_id:f.second_id,dire_team_id:f.first_id});
test('pair discovery requires a unique professional league, independent pairs and an unambiguous time window',()=>{
 const games=schedule(Date.parse(fixture.scheduled)),rows=games.map(pairRow);
 const lookup=(r,fixtures=games,entries=[alternate],stages=[season])=>{
  const missing=[],direct=resolveStages(stages,entries,when,missing);
  return discoverStages(missing,entries,fixtures,when,{rows:r,fromAt:'2026-12-15T00:00:00Z'},direct);
 };
 assert.equal(lookup(rows)[0].series,4);
 assert.deepEqual(lookup(rows.slice(0,2)),[]);
 assert.deepEqual(lookup(rows.map(r=>({...r,radiant_team_id:r.radiant_team_id==='14'?'12':r.radiant_team_id,
  dire_team_id:r.dire_team_id==='14'?'12':r.dire_team_id}))),[]);
 const sameDay=games.map((g,i)=>({...g,scheduled:new Date(Date.parse(fixture.scheduled)-i*3600000).toISOString()}));
 assert.deepEqual(lookup(sameDay.map(pairRow),sameDay),[]);
 const repeated=games.map(g=>({...g,first_name:'A',second_name:'B',first_id:'11',second_id:'12'}));
 assert.deepEqual(lookup(repeated.map(pairRow),repeated),[]);
 const sparse=[...games,...games.slice(0,3).map((g,i)=>({...g,fixture:String(200+i),second_name:'Other',second_id:'333'}))];
 assert.deepEqual(lookup(rows.slice(0,3),sparse),[]);
 assert.deepEqual(lookup(rows.map((r,i)=>i? r:{...r,leagueid:'997'})),[]);
 assert.deepEqual(lookup(rows,games,[{...alternate,tier:'excluded'}]),[]);
 assert.deepEqual(lookup(rows,games,[alternate,annual]),[]);
 assert.deepEqual(lookup(rows,games,[alternate,{...annual,tier:'excluded'}]),[]);
 assert.deepEqual(lookup(rows,games,[alternate,annual,{...annual,leagueid:'910'}]),[]);
 const overlap={...games[0],fixture:'55',league_key:'21',edition_id:'333'};
 assert.deepEqual([...lookup(rows,[...games,overlap])[0].allowed.keys()],['11','12','13']);
 const overflow=[...rows,...['101','102','103'].map(match_id=>({...rows[0],match_id}))];
 assert.deepEqual([...lookup(overflow)[0].allowed.keys()],['11','12','13']);
 const other={...season,stage:'72',edition_id:'200',edition:'Season 5 2026'};
 const later=games.map(g=>({...g,...other,scheduled:new Date(Date.parse(g.scheduled)-6*3600000).toISOString()}));
 assert.deepEqual(lookup([...rows,...later.map((g,i)=>({...pairRow(g),match_id:String(88+i)}))],
  [...games,...later],[alternate],[season,other]),[]);
});
test('bounded pair index rejects duplicate IDs, truncated sets, invalid sides and unrequested player rows',async()=>{
 const row=pairRow(fixture),calls=[];
 const read=items=>mock(items,calls).getTournamentPairIndex(fixture.fetched_at.toISOString(),when.toISOString());
 await read([row]);
 assert.doesNotMatch(new URL(calls[0]).searchParams.get('sql'),/account_id|radiant_win|player_matches|kills|score/);
 for(const rows of [[row,row],[{...row,dire_team_id:row.radiant_team_id}],
    Array.from({length:1001},(_,i)=>({...row,match_id:String(20+i)}))])
  await assert.rejects(read(rows),{code:'source_schema_invalid'});
 assert.throws(()=>mock([]).getTournamentPairIndex('2026-12-01T00:00:00Z',when.toISOString()));
 await assert.rejects(mock(slots).getTournamentMapRosters('900',[],now.toISOString(),undefined,['999']),{code:'source_schema_invalid'});
});

test('a verified list can load 54 or 100 maps with just one request left after indexing',async()=>{
 for(const count of [50,54,100]){
  const allowed=Array.from({length:count},(_,i)=>String(5000+i));
  const players=allowed.flatMap(match_id=>slots.map(p=>({...p,match_id})));
  const calls=[];
  const client=mock(players,calls);
  await client.getLeagues();
  const obs=await client.getTournamentMapRosters('900',[],now.toISOString(),undefined,allowed);
  assert.equal(client.requestsUsed,2);
  const query=new URL(calls[1]).searchParams.get('sql');
  assert.ok(query.includes('match_id IN ('+allowed.join(',')+')'));
  assert.ok(query.includes('LIMIT '+count+')'));
  const {maps,scanned}=project(obs,'900',[],now,allowed);
  assert.equal(scanned,count);
  assert.equal(maps.flatMap(m=>m.sides.filter(s=>s.players)).length,count*2);
  assert.throws(()=>project(obs,'900',[],now,allowed.slice(1)));
  if(count>50){
   assert.throws(()=>project(obs,'900',[],now));
   await assert.rejects(mock(players).getTournamentMapRosters('900',[],now.toISOString()),{code:'source_schema_invalid'});
  }
 }
 for(const ids of [[],['12)'],Array.from({length:101},(_,i)=>String(i+1))])
  assert.throws(()=>mock([]).getTournamentMapRosters('900',[],now.toISOString(),undefined,ids));
});

test('one cache per league, repeat suppression, failed refresh, expiry and stage isolation',async()=>{
 const base=process.env.DATABASE_URL;assert(base);
 const name='prep_trial_'+randomBytes(8).toString('hex'),url=new URL(base);url.pathname='/'+name;
 const admin=createDatabase(base);let db;
 try{
  await sql`CREATE DATABASE ${sql.id(name)}`.execute(admin);
  db=createDatabase(url.href);
  await sql.raw(`CREATE SCHEMA schedule_feed;CREATE SCHEMA preparation_authority;
   CREATE TABLE schedule_feed.pages(id int,snapshot_text text,fetched_at timestamptz DEFAULT now());
   CREATE TABLE preparation_authority.extra_pages(id int,body text,fetched_at timestamptz DEFAULT now());
   CREATE TABLE preparation_authority.stage_scope(stage bigint,schedule_id int,extra_id int,watch_until timestamptz,failure text);
   INSERT INTO preparation_authority.stage_scope VALUES(71,1,NULL,now()+interval '1 day',NULL),(72,1,NULL,now()+interval '1 day',NULL);
  `).execute(db);
  const page={data:['71','72'].map(providerTournamentId=>({tournament:{providerTournamentId},league:{name:stage.league},eventSeries:{name:'#4'}}))};
  await sql`INSERT INTO schedule_feed.pages VALUES(1,${JSON.stringify(page)})`.execute(db);
  const ddl=await readFile(new URL('install.sql',import.meta.url),'utf8');
  await sql.raw(ddl.slice(ddl.indexOf('CREATE SCHEMA'),ddl.indexOf('GRANT USAGE'))).execute(db);
  const upgrade=await readFile(new URL('season.sql',import.meta.url),'utf8');
  await sql.raw(upgrade.slice(upgrade.indexOf('ALTER TABLE'),upgrade.indexOf('GRANT SELECT'))).execute(db);
  const pairs=await readFile(new URL('pairs.sql',import.meta.url),'utf8');
  await sql.raw(pairs.slice(pairs.indexOf('ALTER TABLE'),pairs.lastIndexOf('DO $$'))).execute(db);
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
  const year=now.getUTCFullYear();
  const next={data:[{providerMatchId:'400',tournament:{providerTournamentId:'71'},
   league:{name:stage.league,providerLeagueId:'15'},eventSeries:{name:'Season 4 '+year,providerEventSeriesId:'100'},
   seriesBestOf:3,scheduledAt:new Date(start_time*1000).toISOString(),status:'not_started',
   opponents:[{name:'A',providerTeamId:'11'},{name:'B',providerTeamId:'12'}]}]};
  await sql`UPDATE schedule_feed.pages SET snapshot_text=${JSON.stringify(next)},fetched_at=now()-interval '3 hours'`.execute(db);
  await sql`INSERT INTO preparation_authority.extra_pages VALUES(2,${JSON.stringify(next)},now())`.execute(db);
  const fixtureCount=async()=> (await sql`SELECT fixture FROM tournament_maps.fixtures`.execute(db)).rows.length;
  assert.equal(await fixtureCount(),1);
  for(const change of [{status:'canceled'},{opponents:[]},
     {opponents:[next.data[0].opponents[0],{name:'B',providerTeamId:'99'}]},
     {scheduledAt:new Date(start_time*1000+10800000).toISOString()}]){
   await sql`UPDATE preparation_authority.extra_pages SET body=${JSON.stringify({data:[{...next.data[0],...change}]})}`.execute(db);
   assert.equal(await fixtureCount(),0);
  }
  const delayed=new Date(start_time*1000+60000).toISOString();
  await sql`UPDATE preparation_authority.extra_pages SET body=${JSON.stringify({data:[{...next.data[0],scheduledAt:delayed}]})}`.execute(db);
  assert.equal((await sql`SELECT scheduled FROM tournament_maps.fixtures`.execute(db)).rows[0].scheduled,delayed);
  await sql`UPDATE preparation_authority.extra_pages SET body=${JSON.stringify(next)}`.execute(db);
  await sql`UPDATE tournament_maps.directory SET entries=${JSON.stringify([{...annual,name:'Test League '+year}])}::jsonb`.execute(db);
  await sql`DELETE FROM tournament_maps.retry`.execute(db);
  const firstPage=Array.from({length:50},(_,i)=>slots.map(s=>({...s,match_id:String(2000+i),radiant_name:'Other'}))).flat();
  const twoPages=new OpenDotaClient({maxRequests:2,attempts:1},{sleep:async()=>{},fetch:async url=>{
   const query=url.searchParams.get('sql');
   assert.match(query,new RegExp('start_time>='+(start_time-1800)));
   const rows=query.includes('NOT IN (2000,2001,')?slots:firstPage;
   return Response.json({rows,rowCount:rows.length,err:null});
  }});
  const filtered=await collect(db,twoPages);
  assert.equal(filtered.maps,1);
  assert.equal(filtered.filtered,50);
  assert.equal(filtered.scanned,51);
  assert.equal(filtered.requests,2);
  assert.deepEqual(await read(),['71']);
  next.data[0].eventSeries.providerEventSeriesId='101';
  await sql`UPDATE schedule_feed.pages SET snapshot_text=${JSON.stringify(next)}`.execute(db);
  assert.deepEqual(await read(),[]);
  await sql`UPDATE schedule_feed.pages SET fetched_at=now()`.execute(db);
  assert.equal((await collect(db,mock(slots,calls))).status,'awaiting_fixtures');
  assert.deepEqual(await read(),[]);
  const games=schedule(start_time*1000);
  let rows=games.map(pairRow);
  const asFixture=g=>({...next.data[0],providerMatchId:g.fixture,scheduledAt:g.scheduled,
    opponents:[{name:g.first_name,providerTeamId:g.first_id},{name:g.second_name,providerTeamId:g.second_id}]});
  const event={data:games.map(asFixture)};
  await sql`UPDATE schedule_feed.pages SET snapshot_text=${JSON.stringify(event)},fetched_at=now()-interval '6 days'`.execute(db);
  await sql`DELETE FROM tournament_maps.directory`.execute(db);
  const requests=[];
  const client=()=>new OpenDotaClient({maxRequests:2,attempts:1},{sleep:async()=>{},fetch:async url=>{
   const query=url.searchParams.get('sql');
   requests.push(query);
   if(!query)return Response.json([alternate]);
   const pageSize=Number([...query.matchAll(/LIMIT (\d+)/g)].at(-1)[1]);
   const records=query.includes('player_matches')?rows.slice(0,pageSize).flatMap(r=>slots.map(p=>({
    ...p,match_id:r.match_id,leagueid:r.leagueid,start_time:r.start_time,radiant_team_id:r.radiant_team_id,
    dire_team_id:r.dire_team_id,radiant_name:r.radiant_name,dire_name:r.dire_name}))):rows;
   return Response.json({rows:records,rowCount:records.length,err:null});
  }});
  assert.equal((await collect(db,client())).status,'indexed');
  assert.equal(requests.length,2);
  assert.equal((await collect(db,client())).maps,4);
  assert.match(requests[2],/match_id IN \(10,11,12,13\)/);
  assert.deepEqual(await read(),['71']);
  event.data.pop();
  await sql`UPDATE schedule_feed.pages SET snapshot_text=${JSON.stringify(event)}`.execute(db);
  assert.equal((await collect(db,client())).status,'idle');
  assert.deepEqual(await read(),[]);
  assert.equal(requests.length,3);
  await sql`UPDATE tournament_maps.directory SET pair_index=NULL`.execute(db);
  assert.equal((await collect(db,mock(null))).reason,'pair_index_unavailable');
  assert.equal((await collect(db,client())).pairIndex,'deferred');
  assert.equal(requests.length,3);
  // Warm directory, cold pair index: only one of two requests remains for all 54 maps.
  const series=Array.from({length:18},(_,i)=>({...games[i%4],fixture:String(1000+i),
    scheduled:new Date((start_time-i*12*3600)*1000).toISOString()}));
  rows=series.flatMap((game,i)=>[0,1,2].map(n=>({...pairRow(game),match_id:String(3000+i*3+n),
    start_time:Date.parse(game.scheduled)/1000+n*1800})));
  const data=series.map(asFixture);
  await sql`UPDATE schedule_feed.pages SET snapshot_text=${JSON.stringify({data})},fetched_at=now()-interval '9 days'`.execute(db);
  await sql`UPDATE tournament_maps.directory SET pair_index=NULL`.execute(db);
  await sql`DELETE FROM tournament_maps.cache WHERE league_id=${alternate.leagueid}`.execute(db);
  const full=await collect(db,client());
  assert.equal(full.requests,2);
  assert.equal(full.maps,54);
  assert.equal(full.fives,108);
  assert.deepEqual(await read(),['71']);
  assert.equal((await collect(db,client())).status,'idle');
  assert.equal(requests.length,5);
 }finally{
  if(db){await db.destroy();await sql`DROP DATABASE ${sql.id(name)}`.execute(admin);}
  await admin.destroy();
 }
});
