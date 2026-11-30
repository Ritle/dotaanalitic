import assert from 'node:assert/strict';
import test from 'node:test';
import {scoreTeam,summarize} from '../../tools/research/bo3-filtered-form.mjs';

function fixture() {
  const ids=['1','2','3','4','5'],opponents=['6','7','8','9','10'];
  const maps=new Map(),outcomes=new Map();
  for (let i=1;i<=6;i++) {
    const id=String(i),reversed=i%2===0,sides=(reversed?[opponents,ids]:[ids,opponents]).map(accounts=>({accounts}));
    const expectedA=reversed ? 0.2 : 0.8;
    maps.set(id,{id,start:'10',end:'20',sides,expectedA:i===6 ? null : expectedA});
    const [teamA,teamB]=sides.map(s=>s.accounts.map(accountId=>({accountId})));
    outcomes.set(id,{isPro:true,teamAWon:!reversed,teamA,teamB,seriesKey:'prior',matchId:id,startedAtUs:'10',completedAtUs:'20'});
  }
  const players=ids.map(account=>({account,games:[...maps.keys()].map(id=>({id,both:id!=='6'}))}));
  const original={players:ids.map(account=>({account,mapIds:[...maps.keys()]}))};
  return [players,original,maps,outcomes,{id:'200',firstMap:'201',cutoff:'21'}];
}

test('averages signed prior-map residuals for the five players with equal player weights',()=>{
  const args=fixture();
  args[0][0].games[5].both=true;
  args[2].get('6').expectedA=.8;
  args[1].players[0].score=.3;
  const {players,score}=scoreTeam(...args);
  assert(Math.abs(players[0].score-.3)<1e-12);
  assert(Math.abs(score-.22)<1e-12);
  assert.equal(players[1].usedMapIds.length,5);
});
test('four retained maps for even one player leave a five unscored',()=>{
  const args=fixture();
  args[0][0].games[0].both=false;
  assert.equal(scoreTeam(...args).score,null);
});
test('rejects swapped sides in the archived outcome, late completion and changed window membership',()=>{
  const args=fixture(),outcome=args[3].get('1');
  assert.throws(()=>scoreTeam(...args.slice(0,4),{...args[4],cutoff:'20'}));
  args[3].set('1',{...outcome,teamA:outcome.teamB,teamB:outcome.teamA});
  assert.throws(()=>scoreTeam(...args),/side mismatch/);
  args[0][0].games.pop();
  assert.throws(()=>scoreTeam(...args));
});
test('counts flips in each direction and reports a tie separately from chosen favorites',()=>{
  const rows=[['A','B','A','A'],['A','A','B','A'],['B','A','tie','B']].map(
    ([elo,original,filtered,winner],id)=>({id,elo,original,filtered,winner}));
  const s=summarize(rows);
  assert.deepEqual(s.originalToFiltered,{paired:2,changed:[0,1],fixed:1,introduced:1});
  assert.equal(s.scores.filtered.ties,1);
  assert.equal(s.scores.filtered.correct,1);
});
