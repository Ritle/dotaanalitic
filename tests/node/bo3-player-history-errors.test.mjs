import assert from 'node:assert/strict';
import test from 'node:test';
import { playerHistory, summary } from '../../tools/research/bo3-player-history-errors.mjs';

const day = 86400000000n;
const players = Array.from({length:10}, (_,i) => ({playerId:String(i+1), accountId:String(i+101), maps:2}));
const pastMap = (n, time) => ({matchId:String(n), startedAtUs:String(time-1000n), completedAtUs:String(time),
  teamA:players.slice(5), teamB:players.slice(0,5)});
const feature = {scenario:{cutoffAtUs:String(11n*day)}, teamA:players.slice(0,5), teamB:players.slice(5),
  history:{usedMatchIds:['1','2']}};
const inventory = new Map([['1',pastMap(1,7n*day)],['2',pastMap(2,5n*day)],['3',pastMap(3,10n*day)]]);

test('counts only maps actually used by Elo, across side swaps, with the latest completion irrespective of iteration order', () => {
  const rows = playerHistory(feature,inventory,new Set(['3']));
  assert.equal(rows.length,10);
  assert(rows.every(r => r.maps === 2 && r.daysSinceLast === 4 && r.lastCompletedAtUs === String(7n*day)));
  assert.equal(rows.filter(r => r.side === 'A').length,5);
  const empty = {...feature, history:{usedMatchIds:[]}, teamA:feature.teamA.map(p=>({...p,maps:0})),
    teamB:feature.teamB.map(p=>({...p,maps:0}))};
  assert(playerHistory(empty,inventory,new Set()).every(r=>r.lastCompletedAtUs === null && r.daysSinceLast === null));
});

test('rejects exact cutoff, future maps, target series and divergent counts', () => {
  for (const t of [11n*day,12n*day])
    assert.throws(()=>playerHistory(feature,new Map([...inventory,['2',pastMap(2,t)]]),new Set()));
  assert.throws(()=>playerHistory(feature,inventory,new Set(['1'])));
  assert.throws(()=>playerHistory({...feature,history:{usedMatchIds:['1','1']}},inventory,new Set()));
  assert.throws(()=>playerHistory({...feature,history:{usedMatchIds:['1']}},inventory,new Set()));
});

test('each series contributes once in each analysis; exact band boundaries and empty rates are preserved', () => {
  const rows = [[5,0],[10,7],[20,30],[50,90]].map(([leastMaps,longestGapDays]) =>
    ({leastMaps,longestGapDays,probability:0.75,teamAWon:true}));
  const stats = summary(rows);
  assert.equal(stats.overall.n,4);
  for (const bins of [stats.byLeastMaps,stats.byLongestGapDays]) assert(bins.every(b=>b.n===1 && b.correct===1));
  assert.equal(summary([]).byLongestGapDays[0].accuracy,null);
});
