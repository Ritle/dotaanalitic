import assert from 'node:assert/strict';
import test from 'node:test';
import {compareFinal,summarize} from '../../tools/research/bo5-upper-bracket-comparison.mjs';

const cutoff='2026-01-02T12:00:00.000Z';
const route={status:'verified',endedAt:'2026-01-02T11:00:00.000Z'};
const target={series:'1',league:'2',cutoff,kind:'double_elimination',bothVerified:true,teams:['10','20'],
  routes:[{...route,team:'20',route:'upper'},{...route,team:'10',route:'lower'}]};
const elo={id:'1',league:'2',start:cutoff,firstMap:'3',teamAId:'200',teamBId:'100',
  teamAWon:false,researchSeriesProbability:0.25};
const group={providerSeriesId:'1',bestOf:5,maps:[
  {id:'3',startedAt:cutoff,radiant:'100',dire:'200',externalRadiant:'20',externalDire:'10'}]};
const audit={providerSeriesId:'1',terminalObserved:true,independence:'exposed',observedWinnerTeamId:'100'};

test('maps winner and favorite by team identity even when upper team is side B',()=>{
  const row=compareFinal(target,elo,group,audit);
  assert.equal(row.probabilityUpper,0.75);
  assert.deepEqual([row.winner,row.favorite,row.agreement],['20','20','agree']);
  const tie=compareFinal(target,{...elo,researchSeriesProbability:0.5},group,audit);
  assert.deepEqual(summarize([row,tie]),{n:2,upperWins:2,eloCorrect:1,eloTies:1});
});

test('rejects source disagreements and an earlier series ending at the final cutoff',()=>{
  assert.throws(()=>compareFinal(target,{...elo,teamAWon:true},group,audit));
  assert.throws(()=>compareFinal({...target,routes:[{...target.routes[0],endedAt:cutoff},target.routes[1]]},
    elo,group,audit));
});
