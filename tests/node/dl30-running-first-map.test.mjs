import test from 'node:test';
import assert from 'node:assert/strict';
import {selectValveEvidence} from '../../tools/research/dl30-valve-results.mjs';
import {resolveRunningFirstMap} from '../../tools/research/dl30-running-first-map.mjs';
import {compareFirstMapLineups} from '../../tools/research/dl30-first-map-lineups.mjs';

// Synthetic ongoing series with a completed first map. The model's team A played Dire.
const score={meetingId:'42',teamA:'1647',teamB:'1654'};
const start='2026-12-02T10:00:00.000Z',end='2026-12-02T10:40:00.000Z';
const game={id:70,match_id:42,position:1,status:'finished',finished:true,forfeit:false,length:2400,
  begin_at:start,end_at:end,winner:{id:1654,type:'Team'}};
const match={id:42,name:'Synthetic',number_of_games:3,match_type:'best_of',status:'running',draw:false,
  tournament_id:22545,serie_id:11243,videogame:{slug:'dota-2'},forfeit:false,game_advantage:null,games:[game],
  opponents:[1647,1654].map(id=>({type:'Team',opponent:{id,name:null}}))};
const source={fetchedAt:end,payloadSha256:'e'.repeat(64)};
const radiant=['1','2','3','4','5'],dire=['6','7','8','9','10'];
const receipt={id:'91',teams:['2586976','2163'],start,duration:2400,fetchedAt:end,sha256:'c'.repeat(64),
  lineup:[...radiant.map((a,i)=>[i,a]),...dire.map((a,i)=>[128+i,a])]};
const node={seriesId:'90',firstMapBound:true,complete:false,teams:receipt.teams,start,
  matches:[{id:'91',duration:2400,winner:'2586976'}],details:[receipt]};
const select=(nodes=[node],page=[match])=>selectValveEvidence({nodes,graph:{fetchedAt:end}},page,score,'first_map');
const unexpected=()=>assert.fail('unexpected API request');

test('one finished map compares both fives with no series verdict and reuses a saved fallback',async()=>{
  const proof=select();
  const early=await resolveRunningFirstMap(score,match,source,proof,null,unexpected);
  assert.deepEqual(early,{state:'corroborated',mapId:'91',providerGameId:'70',source:'valve'});
  const link={status:'unresolved',runningFirstMap:early};
  assert.equal(compareFirstMapLineups(score,[dire,radiant],link,proof).status,'matched');
  assert.equal(link.correct,undefined);
  const missing=select([{...node,details:[]}]);
  const backup={...receipt,provider:'opendota',league:'20635',winner:'2586976'};
  const resolved=await resolveRunningFirstMap(score,match,source,missing,null,async()=>backup);
  assert.equal(resolved.source,'opendota');
  assert.deepEqual(await resolveRunningFirstMap(score,match,source,select([{...node,details:[]}]),backup,unexpected),resolved);
  assert.deepEqual(await resolveRunningFirstMap(score,match,source,select([{...node,details:[]}]),backup,null),resolved);
});

test('ambiguous binding, clock, duration, forfeit and incomplete maps cannot establish early attendance',async()=>{
  for(const [m,v] of [
    [match,select([node,node])],[match,select([node],[match,{...match,id:43}])],
    [match,select([{...node,firstMapBound:false}])],[match,select([{...node,matches:[{...node.matches[0],winner:'2163'}]}])],
    [{...match,games:[{...game,length:2300}]},select()],[{...match,games:[game,{...game,id:71}]},select()],
    [{...match,games:[{...game,finished:false}]},select()],[{...match,forfeit:true},select()],
    [match,{...select(),graph:{fetchedAt:start}}],[match,select([{...node,details:[{...receipt,id:'92'}]}])],
    [{...match,games:[{...game,begin_at:'2026-12-01T10:00:00Z',end_at:'2026-12-01T10:40:00Z'}]},select()]
  ])assert.notEqual((await resolveRunningFirstMap(score,m,source,v,null,unexpected)).state,'corroborated');
});
