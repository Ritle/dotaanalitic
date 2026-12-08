import assert from 'node:assert/strict';
import test from 'node:test';
import {resolve, witness} from '../../tools/research/reconcile-dubai22-playin.mjs';

const utc = seconds => new Date(seconds * 1000).toISOString();
const game = (position,from,to) => ({position, beginAt:utc(from), endAt:utc(to), nativeId:null, status:'finished',forfeit:false});
const target = {format:3, status:'finished', forfeit:false, games:[game(1,111,125),game(2,155,185)]};
const teams = ['10','20'];
const map = (id,start,reverse) => ({match_id:id, series_id:'99', series_type:1, start_time:String(start), duration:30,
  radiant_team_id:teams[reverse ? 1 : 0], dire_team_id:teams[reverse ? 0 : 1]});
const maps = [map('1',70,false),map('2',150,true)];
const entry = {seriesId:'99',maps:['1','2']};
const grid = {nodes:[{...entry,nodeId:'37',started:true,completed:true,type:2}],infos:[{...entry,type:1}]};

test('complete node and pair survive a side swap and retain a genuine clock gap', () => {
  const result = resolve(target,teams,maps.toReversed(),grid);
  assert.deepEqual(result.positions.map(p => [p.mapId,p.intervalGapSeconds]), [['1',11],['2',0]]);
});
test('refuses another series for the pair, a partial Valve node, conflicting native ID and disjoint clocks', () => {
  assert.throws(() => resolve(target,teams,[...maps,{...maps[0],series_id:'100'}],grid));
  assert.throws(() => resolve(target,teams,maps,{...grid,nodes:[{...grid.nodes[0],maps:['2']}]}));
  assert.throws(() => resolve({...target,games:[{...target.games[0],nativeId:'3'},target.games[1]]},teams,maps,grid));
  assert.throws(() => resolve({...target,games:[game(1,300,330),game(2,350,380)]},teams,maps,grid));
});
test('BO1 witness uses the named opponent and rejects two matches in the same interval', () => {
  const fixture = {id:123,format:1,status:'finished',forfeit:false,
    opponents:[{id:7,name:'SEA'},{id:8,name:'OG'}],games:[game(1,71,99)]};
  const m = {...maps[0],series_type:0,radiant_name:'Archived name',dire_name:'OG'};
  assert.equal(witness(fixture,[m],7).nativeTeamId,'10');
  assert.throws(() => witness(fixture,[m,{...m,match_id:'3'}],7));
});
