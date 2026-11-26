import assert from 'node:assert/strict';
import test from 'node:test';
import {screenEditions} from '../../tools/research/review-bo3-2024-editions.mjs';

function fixture() {
  const iso = t => new Date(t*1000).toISOString();
  const maps = ['101','102'];
  const games = maps.map((nativeId,i) => ({position:i+1, nativeId, status:'finished', forfeit:false,
    beginAt:iso(100+i*100), endAt:iso(150+i*100)}));
  const grid = {nodes:[{nodeId:'11',seriesId:'20',type:2,started:true,completed:true,maps:[...maps]}],
    infos:[{seriesId:'20',type:1,maps:[...maps]}]};
  return {exposure:{inventory:{mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]}},
    editions:[{leagueId:'7',edition:'2',name:'Synthetic',catalogue:{id:2,stages:[{id:5,tier:'s'}]},
      valve:{leagueId:'7',grid,emptyBo3:[]},meetings:{total:1,rows:[{id:3,stage:5,format:3,status:'finished',
        forfeit:false,beginAt:iso(99),endAt:iso(251),games}]}}],
    openDota:{source:{limit:50},rows:maps.map((match_id,i) => ({match_id,leagueid:7,series_id:'999',
      series_type:1,start_time:String(101+i*100),duration:48}))}};
}

test('a three-provider metadata match still needs independent admission', () => {
  const r = screenEditions(fixture());
  assert.equal(r.finishedBo3,1);
  assert.equal(r.metadataCandidates,1);
  assert.equal(r.independentSeriesAdmitted,0);
  assert.equal(r.registrationAllowed,false);
});

test('a newly discovered exposed sibling excludes even a previously clean time match', () => {
  const x = fixture();
  x.editions[0].valve.grid.infos[0].maps.push('103');
  x.exposure.inventory.mapIds.push('103');
  const e = screenEditions(x).editions[0];
  assert.equal(e.statuses.previously_seen,1);
  assert.equal(e.metadataCandidates,0);
  assert.equal(e.finishedBo3,1);
});

test('an unlinked scheduled match stays unresolved while native exposure remains auditable', () => {
  const x = fixture();
  x.editions[0].meetings.rows[0].games[0].nativeId = '777';
  x.exposure.inventory.mapIds.push('101');
  const e = screenEditions(x).editions[0];
  assert.equal(e.statuses.time_unresolved,1);
  assert.equal(e.previouslySeenOpenDotaBo3,1);
  assert.equal(e.valveBo3NodesWithSeenMap,1);
  assert.deepEqual(e.valveBo3[0].previouslySeenMaps,['101']);
  assert.equal(e.finishedBo3,1);
});
