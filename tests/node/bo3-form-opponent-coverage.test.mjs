import assert from 'node:assert/strict';
import test from 'node:test';
import {auditWindow,summarize} from '../../tools/research/bo3-form-opponent-coverage.mjs';
import {replayRolling} from '../../tools/research/bo3-rolling-core.mjs';
import {recentForm} from '../../tools/research/bo5-recent-form.mjs';

function fixture() {
  const five=start=>Array.from({length:5},(_,i)=>({accountId:String(start+i),playerId:String(start+i)}));
  const a=five(1), b=five(6), c=five(11);
  const target={cutoffAtUs:'100',mapIds:['999'],seriesKey:'target',teamA:a,teamB:b};
  const maps=Array.from({length:8},(_,i)=>({matchId:String(i+1),seriesKey:'prior',isPro:true,
    teamA:i===6?c:a,teamB:i===6?a:b,teamAWon:true,startedAtUs:String(i===5?42:i*10+1),completedAtUs:String(i*10+2)}));
  const form=recentForm(target);
  const baseline=replayRolling(maps,[],target,[],'per_map',form.observe);
  return {context:{target,maps,reasons:[],row:{seriesId:'999',edition:'1',baseline}},frozen:form.finish()};
}

test('strength requires five completed maps strictly before each historical start',()=>{
  const {context,frozen}=fixture();
  const row=auditWindow(context,frozen);
  const get=id=>row.maps.find(m=>m.id===id);
  const boundary=get('6');
  assert.deepEqual(boundary.sides[0].priorCounts,[4,4,4,4,4]);
  assert.equal(boundary.expectedA,null);
  const mixed=get('7');
  assert.equal(mixed.sides[0].meanElo,null);
  assert(mixed.sides[1].meanElo>1500);
  assert.equal(mixed.expectedA,null);
  assert(get('8').expectedA>0.5);
  const game=row.players[0][0].games.find(g=>g.id==='7');
  assert.deepEqual(game,{id:'7',opponent:false,both:false,unseen:true});
  const summary=summarize([row]);
  assert.equal(summary.distinctMaps,8);
  assert.equal(summary.uses,75);
  assert.equal(summary.opponent.readyUses,10);
  assert.deepEqual(summary.both.thresholds[1],{players:10,teams:2,series:1});
  assert.deepEqual(summary.both.thresholds[5],{players:0,teams:0,series:0});
  assert.equal(summary.unusedWindowSlots,125);
});

test('preserves frozen map membership and rejects changed windows',()=>{
  const {context,frozen}=fixture();
  frozen.teamA.players[0].mapIds.pop();
  assert.throws(()=>auditWindow(context,frozen),/frozen player windows/);
});

test('counts a map once among unique IDs even when the opposite sides differ in coverage',()=>{
  const good={id:'17',opponent:true,both:false,unseen:false};
  const bad={...good,opponent:false,unseen:true};
  const side=(start,game)=>Array.from({length:5},(_,i)=>({account:String(start+i),games:[game]}));
  const result=summarize([{players:[side(1,good),side(6,bad)]}]);
  assert.equal(result.opponent.distinctMixed,1);
  assert.equal(result.opponent.readyUses,5);
  assert.equal(result.missingOpponentWithUnseen,5);
  assert.deepEqual(result.opponent.thresholds[1],{players:5,teams:1,series:0});
});
