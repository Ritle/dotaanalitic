import assert from 'node:assert/strict';
import test from 'node:test';
import {checkBindings,compareCoverage} from '../../tools/research/bo3-premier-replay.mjs';
import {pinned,premierScope,replayDetail} from '../../tools/research/bo3-premier-details.mjs';

test('isolated identity additions cannot claim another frozen player or another account',()=>{
  const anchors=[{playerId:'5',externalAccountId:'99',status:'verified'}];
  const existing={playerId:'5',accountId:'99'},fresh={playerId:'6',accountId:'88'};
  checkBindings(anchors,[existing,fresh],'88');
  for(const bad of [{...fresh,playerId:'5'},{...existing,playerId:'7'},{...existing,accountId:'77'}]){
    assert.throws(()=>checkBindings(anchors,[bad],'88'));
  }
  assert.throws(()=>checkBindings([...anchors,{...anchors[0],status:'rejected'}],[existing],'88'));
});
test('details are bound by map, clock, projection hash, tournament sides and actual slots',async()=>{
  const [witness]=await premierScope();
  const {details:[receipt]}=await pinned('docs/evidence/s3-09-bo3-premier-map-details.json','ff24189b9c8c900268109cffc81f61303314a46109b7355669c2647224b2da6b');
  assert.equal(typeof replayDetail(witness,receipt).data.radiant_win,'boolean');
  for(const patch of [{match_id:'180'},{duration:witness.duration+1},{series_id:'2'},
    {radiant_team_id:witness.dire_team_id},{players:witness.players.toReversed()}]){
    assert.throws(()=>replayDetail({...witness,...patch},receipt));
  }
  assert.throws(()=>replayDetail(witness,{...receipt,projectionSha256:'0'.repeat(64)}));
});
test('newly covered games and unscorable games are outside the paired metrics',()=>{
  const stats=compareCoverage([{before:0.4,after:0.6,teamAWon:true},{before:null,after:0.5,teamAWon:false},
    {before:null,after:null},{before:0.6,after:null,seriesId:'7',teamAWon:true}]);
  assert.equal(stats.played,4);assert.equal(stats.pairedBefore.correct,0);assert.equal(stats.pairedAfter.correct,1);
  assert.equal(stats.newlyCovered.n,1);assert.equal(stats.newlyCovered.ties,1);
  assert.equal(stats.allAfter.n,2);assert.deepEqual(stats.lost,['7']);
  assert.equal(compareCoverage([]).allAfter.brier,null);
});
