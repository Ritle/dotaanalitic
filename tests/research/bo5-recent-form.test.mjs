import assert from 'node:assert/strict';
import test from 'node:test';
import {recentForm,summarize} from '../../tools/research/bo5-recent-form.mjs';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {replayRolling} from '../../tools/research/bo3-rolling-core.mjs';

const five = offset=>Array.from({length:5},(_,i)=>({accountId:String(offset+i)}));
const a=five(10), b=five(20), day=86400000000n, cutoff=100n*day;
const target = {teamA:a,teamB:b,cutoffAtUs:String(cutoff),mapIds:['101']};
function add(form,id,end,residual,sideA=a,sideB=b) {
  form.observe({id:BigInt(id),start:end-1n,end,a:sideA,b:sideB},residual*V1_FEATURE_POLICY.k);
}
test('uses completion order for last 20 and an inclusive lower bound for exact-five history',()=>{
  const form=recentForm(target);
  for (let i=22;i>=1;i--) add(form,i,cutoff-30n*day+BigInt(i-2),i===1?-0.75:0.25);
  const {teamA,teamB,playerFavorite,fiveFavorite}=form.finish();
  assert.equal(teamA.players[0].mapIds.length,20);
  assert.deepEqual(teamA.players[0].mapIds,[...Array(20)].map((_,i)=>String(22-i)));
  assert.equal(teamA.distinctPlayerMaps,20);
  assert.equal(teamA.five.mapIds.length,21);
  assert.equal(teamA.five.mapIds.at(-1),'2');
  assert.equal(teamA.playerScore,0.25);
  assert.equal(teamB.five.score,-0.25);
  assert.deepEqual([playerFavorite,fiveFavorite],['A','A']);
});
test('role order and side swaps preserve exact fives, a substitute preserves only personal evidence',()=>{
  const form=recentForm(target);
  add(form,1,cutoff-day,-0.5,b.toReversed(),a.toReversed());
  add(form,2,cutoff-day/2n,-0.25,[...a.slice(1),...five(40).slice(0,1)],b);
  const {teamA,teamB}=form.finish();
  assert.deepEqual(teamA.five.mapIds,['1']);
  assert.equal(teamA.five.score,0.5);
  assert.deepEqual(teamB.five.mapIds,['2','1']);
  assert.equal(teamA.players.find(p=>p.account==='11').score,0.125);
  assert.equal(teamA.players.find(p=>p.account==='10').score,0.5);
});
test('separates ties and empty history and rejects repeated, target and unfinished maps',()=>{
  const form=recentForm(target);
  assert.equal(form.finish().playerFavorite,null);
  add(form,1,cutoff-31n*day,0);
  assert.equal(form.finish().playerFavorite,'tie');
  assert.equal(form.finish().fiveFavorite,null);
  for (const [id,end] of [[1,cutoff-day],[101,cutoff-day],[3,cutoff],[4,cutoff+day]])
    assert.throws(()=>add(form,id,end,0.5));
});
test('paired denominator includes only actual picks and counts each changed favorite once',()=>{
  const row=(id,p,f)=>({id,eloFavorite:'A',winner:id==='1'?'B':'A',playerFavorite:p,fiveFavorite:f});
  const result=summarize([row('1','B','B'),row('2','B',null),row('3','A','tie')]);
  assert.equal(result.shared.n,1);
  assert.equal(result.all.fiveFavorite.ties,1);
  assert.equal(result.all.fiveFavorite.missing,1);
  assert.deepEqual(result.comparisons.playerFavorite,{paired:3,eloCorrect:2,changed:['1','2'],fixed:1,introduced:1});
});

test('consumes the actual Elo expectation frozen before each historical map',()=>{
  const identified = team=>team.map(p=>({...p,playerId:p.accountId}));
  const t = {...target,seriesKey:'opendota:99',teamA:identified(a),teamB:identified(b)};
  const maps = [true,false].map((teamAWon,i)=>({matchId:String(i+1),seriesKey:'opendota:1',
    startedAtUs:String(cutoff-2n*day+BigInt(i)*day),completedAtUs:String(cutoff-2n*day+BigInt(i)*day+1n),
    isPro:true,teamA:t.teamA,teamB:t.teamB,teamAWon}));
  const form=recentForm(t);
  replayRolling(maps,[],t,[],'per_map',form.observe);
  const scores=form.finish();
  const expected=(0.5-eloLink(V1_FEATURE_POLICY.k))/2;
  assert(Math.abs(scores.teamA.five.score-expected)<1e-12);
  assert(Math.abs(scores.teamB.playerScore+expected)<1e-12);
  assert.equal(scores.fiveFavorite,'B');
});
