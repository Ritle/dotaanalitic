import {test,expect} from 'vitest';
import {checkPandaSeriesResult} from '../src/modules/upcoming/series-result';
import {checkCanonicalMaps} from '../src/modules/scenarios/series-journal-result';
import {linkSeriesResult} from '../../../tools/research/dl30-feed-results.mjs';
const expected={id:'1',teamA:'10',teamB:'20'},fetchedAt='2026-01-03T00:00:00Z';
const game=(position:number,winner:number)=>({id:100+position,position,match_id:1,status:'finished',finished:true,forfeit:false,
 begin_at:`2026-01-02T${9+position}:00:00Z`,end_at:`2026-01-02T${9+position}:45:00Z`,winner:{id:winner,type:'Team'}});
const match=()=>({id:1,name:'Synthetic',videogame:{slug:'dota-2'},status:'finished',forfeit:false,number_of_games:3,match_type:'best_of',draw:false,game_advantage:null,
 begin_at:'2026-01-02T10:00:00Z',end_at:'2026-01-02T12:45:00Z',winner_id:10,winner_type:'Team',
 opponents:[{type:'Team',opponent:{id:20,name:'B'}},{type:'Team',opponent:{id:10,name:'A'}}],results:[{team_id:20,score:1},{team_id:10,score:2}],games:[game(3,10),game(1,20),game(2,10)]});
test('series winner differs from first map; swapped source order and expected A/B are respected',()=>{
 expect(checkPandaSeriesResult(match(),expected,fetchedAt)).toMatchObject({status:'verified_provider_result',teamAWon:true,scoreA:2,scoreB:1,providerGameIds:['101','102','103'],canonicalProOutcome:false});
 expect(checkPandaSeriesResult(match(),{...expected,teamA:'20',teamB:'10'},fetchedAt)).toMatchObject({teamAWon:false,scoreA:1,scoreB:2});
 expect(checkPandaSeriesResult({...match(),end_at:'2026-01-02T12:44:59Z'},expected,fetchedAt)).toMatchObject({status:'verified_provider_result',
  endedAt:'2026-01-02T12:45:00.000Z',reportedEndedAt:'2026-01-02T12:44:59.000Z',warnings:['SERIES_END_BEFORE_LAST_MAP_END']});
});
test('research journal compares the commit witness strictly against the first map and the frozen deadline',()=>{
 const m={...match(),tournament_id:22545,serie_id:11243};
 const first=m.games.find(g=>g.position===1)!;
 first.begin_at='2026-01-02T13:05:00.000123+03:00';
 const row={score:{meetingId:'1',teamA:'20',teamB:'10',status:'scored',researchTeamAWinProbability:.3},
   witness:'2026-01-02T10:05:00.000122Z',deadline:'2026-01-02T10:30:00Z'};
 expect(linkSeriesResult(row,m,fetchedAt)).toMatchObject({reason:'TIMELY_PROVIDER_RESULT',firstMapAt:'2026-01-02T10:05:00.000123Z',
   correct:true,scoreA:1,scoreB:2,winnerTeamId:'10'});
 for(const [witness,reason] of [[null,'WITNESS_MISSING'],['2026-01-02T10:05:00.000123Z','NOT_BEFORE_FIRST_MAP']]){
   expect(linkSeriesResult({...row,witness},m,fetchedAt)).toMatchObject({reason,correct:null});
 }
 expect(linkSeriesResult({...row,deadline:row.witness},m,fetchedAt)).toMatchObject({reason:'NOT_BEFORE_SCHEDULE',correct:null});
 expect(linkSeriesResult({...row,score:{...row.score,researchTeamAWinProbability:.5}},m,fetchedAt).correct).toBeNull();
 expect(linkSeriesResult({...row,score:{...row.score,status:'skipped',researchTeamAWinProbability:null}},m,fetchedAt))
   .toMatchObject({reason:'SCORE_SKIPPED',correct:null,winnerTeamId:'10'});
 expect(linkSeriesResult(row,null,fetchedAt)).toEqual({status:'unresolved',reason:'MEETING_MISSING'});
 expect(linkSeriesResult(row,{...m,status:'postponed'},fetchedAt)).toMatchObject({status:'unresolved',meetingStatus:'postponed'});
 expect(linkSeriesResult(row,{...m,winner_id:20},fetchedAt)).toMatchObject({status:'unresolved',reason:'SERIES_SCORE_CONFLICT'});
});
test('missing decisive map, conflicting result, changed teams, unknown format and technical results are rejected',()=>{
 const m=match();for(const patch of [{games:[game(1,20),game(2,10)]},{winner_id:20},{results:[{team_id:10,score:1},{team_id:20,score:2}]},
  {number_of_games:2},{forfeit:true},{game_advantage:1},{status:'running'},{games:[game(1,20),game(1,10),game(3,10)]},{end_at:'2099-01-01T00:00:00Z'}]){
   expect(checkPandaSeriesResult({...m,...patch},expected,fetchedAt).status).toBe('unavailable');
  }
 expect(checkPandaSeriesResult(m,{...expected,teamA:'99'},fetchedAt).status).toBe('unavailable');
});
test('whole-series reconciliation checks identity, number, time and winner for each pro map',()=>{
 const games=[false,true,true].map((winnerA,i)=>({id:String(101+i),winnerA,begin:game(i+1,10).begin_at,end:game(i+1,10).end_at}));
 const maps=games.map((g,i)=>({id:String(501+i),position:i+1,first_id:'501',number_verified:true,winner_a:g.winnerA,
  receipt_id:String(i+801),began:new Date(g.begin),ended:new Date(g.end)}));
 expect(checkCanonicalMaps(games,[...maps].reverse())).toMatchObject({state:'verified',maps:[{matchId:'501'},{matchId:'502'},{matchId:'503'}]});
 for(const patch of [{id:'501'},{position:3},{number_verified:false},{winner_a:false},{receipt_id:null},
  {began:new Date(games[0]!.begin)},{ended:new Date(games[0]!.end)}]){
  expect(checkCanonicalMaps(games,[maps[0]!,{...maps[1]!,...patch},maps[2]!]).state).toBe('provider');
 }
 expect(checkCanonicalMaps(games,maps.slice(1))).toMatchObject({state:'provider',reason:'SERIES_MAP_MISSING',mapNumber:1});
 expect(checkCanonicalMaps(games,maps.slice(0,1))).toEqual({state:'provider',reason:'SERIES_MAP_MISSING'});
 expect(checkCanonicalMaps(games,maps.map(m=>({...m,first_id:'888'})))).toMatchObject({state:'provider',reason:'BINDING_CONFLICT'});
 const direct=maps.map(m=>({...m,first_id:null}));
 expect(checkCanonicalMaps(games.slice(0,2),direct)).toMatchObject({state:'provider',reason:'SERIES_MAP_SET_CONFLICT'});
 expect(checkCanonicalMaps(games,[{...direct[0]!,position:null,number_verified:false}]))
   .toEqual({state:'provider',reason:'SERIES_MAP_MISSING'});
 expect(checkCanonicalMaps(games,[direct[0]!,{...direct[1]!,winner_a:false},direct[2]!]))
   .toMatchObject({state:'provider',reason:'SERIES_MAP_WINNER_CONFLICT',mapNumber:2});
});
test('a finished 2:0 needs game records before the monitor can verify the provider result',()=>{
 const m={...match(),results:[{team_id:10,score:2},{team_id:20,score:0}],games:[]};
 expect(checkPandaSeriesResult(m,expected,fetchedAt)).toMatchObject({
  status:'unavailable',reason:'SERIES_MAPS_INCOMPLETE',canonicalProOutcome:false});
 expect(checkPandaSeriesResult({...m,games:[game(1,10),game(2,10)]},expected,fetchedAt)).toMatchObject({
  status:'verified_provider_result',providerGameIds:['101','102'],canonicalProOutcome:false});
});
test('2:0 can leave an unplayed placeholder but cannot have a played third map or overlap',()=>{
 const m={...match(),results:[{team_id:10,score:2},{team_id:20,score:0}],games:[game(1,10),game(2,10),{...game(3,20),status:'not_started',finished:false,begin_at:null,end_at:null,winner:null}]};
 expect(checkPandaSeriesResult(m,expected,fetchedAt).status).toBe('verified_provider_result');
 expect(checkPandaSeriesResult({...m,games:[game(1,10),game(2,10),game(3,20)]},expected,fetchedAt)).toMatchObject({reason:'SERIES_GAME_AFTER_DECISION'});
 expect(checkPandaSeriesResult({...match(),games:[game(1,20),{...game(2,10),begin_at:'2026-01-02T10:30:00Z'},game(3,10)]},expected,fetchedAt).status).toBe('unavailable');
});
