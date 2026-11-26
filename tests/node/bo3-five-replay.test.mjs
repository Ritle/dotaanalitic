import assert from 'node:assert/strict';
import test from 'node:test';
import {openingScenario, seriesWinner} from '../../tools/research/bo3-five-replay.mjs';

function fixture(id='1',start='100',end='150',radiantWin=true) {
  const players = [0,1,2,3,4,128,129,130,131,132].map((slot,i)=>({playerSlot:slot,sourceAccountId:String(100+i)}));
  return {matchId:id,startedAtUs:start,endedAtUs:end,isPro:true,ingestState:'accepted',dataRevision:'1',
    radiantWin,radiantTeamId:'20',direTeamId:'2',players:players.toReversed(),receiptPlayers:players,seriesId:null,
    outcome:{matchId:id,teamAId:'20',teamBId:'2',teamAWon:radiantWin,status:'verified',dataRevision:'1',outcomeReceiptId:'5',
      sourceEvidence:{receiptFetchedAt:'2026-11-01T00:00:00Z'}}};
}
const identities = fixture().players.map(p=>({provider:'opendota',externalAccountId:p.sourceAccountId,
  status:'verified',playerId:p.sourceAccountId}));

test('opening map with no series tag retains both receipt lineups and numeric team order',()=>{
  const m = fixture(), first = openingScenario(m,identities);
  assert.deepEqual(first.teamIds,['2','20']);
  assert.equal(first.scenario.targetMatchId,'1');
  assert.equal(first.scenario.cutoffAtUs,'100');
  assert.deepEqual(first.scenario.teamA.map(p=>p.accountId),['105','106','107','108','109']);
  assert.deepEqual(first.scenario.teamB.map(p=>p.accountId),['100','101','102','103','104']);
  assert.throws(()=>openingScenario(m,[...identities,{...identities[0],playerId:'999'}]),/ambiguous/);
  assert.throws(()=>openingScenario({...m,receiptPlayers:m.receiptPlayers.slice(1)},identities));
});

test('series winner follows organizations through side swaps and supports 2–1 finishes',()=>{
  const first = fixture();
  const second = fixture('2','170','200');
  const third = fixture('3','220','250',false);
  second.radiantTeamId = '2'; second.direTeamId = '20';
  second.outcome.teamAId = '2'; second.outcome.teamBId = '20';
  assert.equal(seriesWinner([first,second,third],['2','20']),true);
  third.outcome.teamAWon = true;
  assert.throws(()=>seriesWinner([first,second,third],['2','20']));
});

test('rejects incomplete, overlapping and post-clinch games',()=>{
  const first = fixture(), second = fixture('2','170','200');
  assert.throws(()=>seriesWinner([first],['2','20']));
  assert.throws(()=>seriesWinner([first,{...second,startedAtUs:'130'}],['2','20']));
  assert.throws(()=>seriesWinner([first,second,fixture('3','220','250')],['2','20']),/decisive/);
});
