import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {gzipSync} from 'node:zlib';
import {leagueMapOriginal,leagueRosterOriginal} from '../../../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {projectValveRoster,reviewValveEdition,reviewFiles,scanValveGrid,valveRosterList} from './valve-review.mjs';
import {TournamentMapOrganizationsSchema,TournamentMapListSchema,TournamentMapSuggestionsSchema} from '../../../../packages/contracts/dist/index.js';

const leagueId='23456',leagueKey='21',editionId='34';
const fixture={fixture:'444',league_key:leagueKey,edition_id:editionId,league:'Test',edition:'Season 1 2026',
 first_id:'81',first_name:'A',second_id:'82',second_name:'Team B',format:'3',
 scheduled:'2026-12-19T10:00:00.000Z',fetched_at:'2026-12-18T19:00:00.000Z'};
const at=Date.parse(fixture.scheduled)/1000;
const fetchedAt='2026-12-19T16:00:00.000Z';
const game=(i=0)=>({series_id:String(200+i),team_id_1:'51',team_id_2:'52',start_time:at+3600*i,match_ids:[String(9000+i)]});
const grid={source:{url:leagueRosterOriginal(leagueId),fetchedAt,payloadSha256:'a'.repeat(64)},series:[game(),game(1)]};
function raw(mapId,edit=()=>{}){
 const i=Number(mapId)-9000;
 const m={match_id:mapId,start_time:at+3600*i,radiant_win:true,duration:2000,
  tourney:{league_id:leagueId,radiant_team_id:i%2?52:51,dire_team_id:i%2?51:52,
    radiant_team_name:i%2?'B':'Team A',dire_team_name:i%2?'A':'B'},
  players:Array.from({length:10},(_,k)=>({account_id:123450+k,hero_id:k+1,kills:5,
    player_slot:k<5?k:123+k,team_number:k<5?0:1})).reverse()};
 edit(m);
 const bytes=gzipSync(JSON.stringify(m));
 return {bytes,encoding:'gzip',source:{url:leagueMapOriginal(leagueId,mapId),fetchedAt,
  payloadSha256:createHash('sha256').update(bytes).digest('hex')}};
}
const proof=id=>projectValveRoster(raw(id),leagueId,id);
const run=(input={})=>reviewValveEdition({leagueId,leagueKey,editionId,fixtures:[fixture],grid,readMap:proof,...input});
const stage={stage:'71',league_key:leagueKey,edition_id:editionId,league:fixture.league,edition:fixture.edition};
const reviewInput={leagueId,leagueKey,editionId,fixtures:[fixture],grid,readMap:proof};
test('editor uses only accepted maps and joins heroes by slot, including reversed players and swapped sides',async()=>{
 const list=await valveRosterList(reviewInput,stage);
 assert.deepEqual(list.maps.map(m=>m.mapId),['9001','9000']);
 assert.deepEqual(list.maps.map(m=>m.sides[1].externalTeamId),['51','52']);
 assert.deepEqual(list.maps[0].sides[1].players[0],{accountId:'123455',heroId:'6',name:null,persona:null});
 assert.equal(list.maps[0].source.fixtureId,fixture.fixture);
 assert.equal(list.maps[0].source.seriesId,'201');
 assert.equal(list.grid.payloadSha256,grid.source.payloadSha256);
 assert.equal(TournamentMapSuggestionsSchema.safeParse({status:'ready',list}).success,true);
 assert.equal(TournamentMapListSchema.safeParse(list).success,false);
 assert.equal(TournamentMapOrganizationsSchema.safeParse(list.maps[0]).success,false);
 assert.doesNotMatch(JSON.stringify(list),/radiant_win|duration|kills/);
 await assert.rejects(valveRosterList(reviewInput,{...stage,edition_id:'52'}),/wrong_stage_season/);
 await assert.rejects(valveRosterList(reviewInput,{...stage,league:'Other'}),/wrong_stage_title/);
 assert.equal(await valveRosterList({...reviewInput,fixtures:[fixture,{...fixture,fixture:'45',league_key:'999'}]},stage),null);
});
test('Valve suggestions reject partial, mixed or inconsistent snapshots',async()=>{
 const list=await valveRosterList(reviewInput,stage);
 for(const change of [m=>m.source.provider='opendota',m=>m.source.scope='verified',m=>m.source.leagueId='99',
  m=>m.sides[0].players.pop(),m=>m.sides[0].players[0].name='alias',m=>m.startedAt=fetchedAt,
  m=>m.sides[1].players[0].accountId=m.sides[0].players[0].accountId,
  m=>m.sides[1].players[0].heroId=m.sides[0].players[0].heroId,m=>m.mapId='9000']){
  const copy=structuredClone(list);change(copy.maps[0]);
  assert.equal(TournamentMapSuggestionsSchema.safeParse({status:'ready',list:copy}).success,false);
 }
});

test('screen only the intended time windows and distinguish missing IDs from no overlap',async()=>{
 const entries=[game(),{...game(1),team_id_2:null},{...game(5),team_id_1:'99'}];
 const input={leagueId,leagueKey,editionId,fixtures:[fixture],grid:{...grid,series:entries}};
 const result=scanValveGrid(input,['52','99']);
 assert.deepEqual(result.overlap,['52']);
 assert.equal(result.incomplete,1);
 assert.equal(result.gridMaps,2);
 await assert.rejects(reviewValveEdition(input),/incomplete/);
 assert.throws(()=>scanValveGrid({...input,leagueId:'111'},['51']),/grid_identity/);
});

test('one fixture can span grid rows and reversed sides without revealing accounts or outcomes',async()=>{
 const report=await run();
 assert.equal(report.matchedFixtures,1);
 assert.equal(report.matchedMaps,2);
 assert.deepEqual(report.matches[0].seriesIds,['200','201']);
 assert.deepEqual(report.matches[0].maps.map(m=>m.sides[0].externalTeamId),['51','52']);
 assert.doesNotMatch(JSON.stringify(report),/radiant_win|duration|kills|123450|accountId/);
 assert.equal((await run({grid:{...grid,series:[]}})).matchedMaps,0);
});
test('rematches, late schedule evidence and overfull BO3 are not resolved by guessing',async()=>{
 for(const fixtures of [[fixture,{...fixture,fixture:'45',league_key:'999'}],
  [{...fixture,scheduled:'2026-12-19T10:15:00.000Z',fetched_at:fixture.scheduled}]]){
  const res=await run({fixtures,grid:{...grid,series:[game()]}});
  assert.equal(res.matchedMaps,0);
 }
 const res=await run({grid:{...grid,series:[0,1,2,3].map(game)}});
 assert.equal(res.excluded.length,4);
 assert.equal(res.matches.length,0);
});
test('rejects duplicate maps, conflicting teams, provenance mismatch and incomplete or duplicate slots',async()=>{
 await assert.rejects(run({grid:{...grid,series:[game(),{...game(1),match_ids:['9000']}]}}),/duplicate/);
 await assert.rejects(run({grid:{...grid,series:[{...game(),team_id_2:'53'}]}}),/map_teams/);
 await assert.rejects(run({fixtures:[fixture,fixture]}),/duplicate_fixture/);
 await assert.rejects(run({fixtures:[{...fixture,fetched_at:null}]}));
 await assert.rejects(run({grid:{...grid,series:[{...game(),match_ids:['9000','9005']}]}}),/partial_or_split/);
 await assert.rejects(run({readMap:id=>({...proof(id),projectionSha256:'0'.repeat(64)})}),/participant_digest/);
 for(const edit of [m=>m.players.pop(),m=>m.players[1].account_id=m.players[0].account_id,
  m=>m.players[0].team_number=0,m=>m.players[0].player_slot=128,m=>m.tourney.league_id='89',
  m=>m.players[0].hero_id=m.players[1].hero_id,m=>m.players[0].account_id=4294967295]){
  await assert.rejects(run({readMap:id=>projectValveRoster(raw(id,edit),leagueId,id)}));
 }
});
test('after interruption resume only missing maps and replay offline with no source body on disk',async()=>{
 const folder=await mkdtemp(join(tmpdir(),'valve-roster-review-'));
 try{
  const args=[leagueId,leagueKey,editionId,[fixture],folder],calls=[];
  const client={getCurrentLeagueGrid:async()=>grid,getCurrentLeagueMap:async(l,id)=>{
   calls.push(id);
   if(calls.length===2)throw Error('interrupted');
   return raw(id);
  }};
  await assert.rejects(reviewFiles(...args,client),/interrupted/);
  await assert.rejects(reviewFiles(...args),{code:'ENOENT'});
  const report=await reviewFiles(...args,client);
  assert.deepEqual(calls,['9000','9001','9001']);
  assert.deepEqual(await reviewFiles(...args),report);
  assert.doesNotMatch(await readFile(join(folder,'9000.json'),'utf8'),/radiant_win|duration|kills/);
 }finally{
  for(const file of ['grid.json','9000.json','9001.json'])await rm(join(folder,file),{force:true});
  await rmdir(folder);
 }
});
