import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {completeSeries} from './series-five-history.mjs';
import {adjustedProbability,compareAdjustment,wonPriorSeries} from './bo3-rematch-adjustment.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

const baseline=['.tools/s309-bo3-four-rematch-comparison-r1.json','7b1e8370fce334984753f384b2185493ee2281b6ba7f045e84970deb1ad4f1c4'];

export function historicalWinner(target,record) {
  assert.equal(record.target,target.id);
  assert.equal(record.cutoff,target.cutoff);
  assert(record.series!==target.id && record.league!==target.league);
  const maps=record.maps;
  assert(maps.length>0);
  const native={id:record.series,league:record.league,teams:record.teams,
    start:BigInt(maps[0].start)/1000000n,maps:maps.map(m=>m.id)};
  const series=completeSeries(native,record.bestOf,maps);
  assert(series && series.keys.every(Boolean),'incomplete series or changed five');
  assert.deepEqual(series.keys.toSorted(),target.keys.toSorted());
  assert.equal(series.end,record.end);
  assert(BigInt(series.end)<BigInt(target.cutoff),'prior series still in progress at cutoff');
  assert.deepEqual(series.wins,record.wins);
  assert.equal(series.winner,record.winner);
  const side=wonPriorSeries(target.keys[0],series)?'A':'B';
  assert.equal(record.winnerTargetSide,side);
  return side;
}

export function applyHistory(target,records) {
  const winners=new Map();
  for (const record of records) {
    const id=record.league+'/'+record.series;
    const side=historicalWinner(target,record);
    if (winners.has(id)) assert.equal(winners.get(id),side,'conflicting history');
    winners.set(id,side);
  }
  assert.deepEqual([...winners.keys()].sort(),target.prior,'history differs from frozen coverage');
  const wins=[...winners.values()].filter(side=>side==='A').length;
  return {...target,priorWinners:target.prior.map(id=>winners.get(id)),wins,
    adjusted:adjustedProbability(target.control,wins,winners.size)};
}

export function summarizeChanges(rows) {
  const favorite=p=>p===0.5?null:p>0.5?'A':'B';
  const changed=rows.filter(r=>favorite(r.control)!==favorite(r.adjusted));
  const flips=changed.filter(r=>favorite(r.control) && favorite(r.adjusted));
  const corrected=flips.filter(r=>favorite(r.adjusted)===r.winner).length;
  return {...compareAdjustment(rows),corrected,introduced:flips.length-corrected,
    changedWithTie:changed.length-flips.length,changedIds:changed.map(r=>r.id)};
}

export async function evaluate() {
  const parent=await pinned(...baseline);
  const {early,pilot,queue}=parent.inputs;
  const [first,second,last]=await Promise.all([early,pilot,queue].map(pin=>pinned(...pin)));
  const records=first.rows.map(({target,series,targetSideWon,proofs})=>({
    ...series,target:target.id,cutoff:target.cutoff,series:series.id,maps:proofs,winnerTargetSide:targetSideWon
  }));
  records.push(...second.rows.filter(r=>r.countsInHistory),...last.rows.filter(r=>r.status==='confirmed' && r.countsInHistory));
  const editions=new Set(parent.rows.map(r=>r.league));
  const ids=new Set(parent.rows.map(r=>r.id));
  assert(records.every(r=>ids.has(r.target) && !editions.has(r.league)));
  const byTarget=Map.groupBy(records,r=>r.target);
  const rows=parent.rows.map(r=>applyHistory(r,byTarget.get(r.id)??[]));
  const summarize=group=>({all:summarizeChanges(group),covered:summarizeChanges(group.filter(r=>r.prior.length))});
  const overall=summarize(rows);
  assert.deepEqual([ids.size,rows.length,overall.covered.n,editions.size],[141,141,38,4]);
  const byLeague=Object.fromEntries([...Map.groupBy(rows,r=>r.league)].map(([league,group])=>[league,summarize(group)]));
  const improvedEditions=Object.values(byLeague).filter(g=>g.all.bothLower).length;
  return {format:'bo3-four-rematch-adjustment-v1',registration:'a16aecd',purpose:'development_only',
    independent:false,deployable:false,availability:parent.availability,inputs:{baseline,early,pilot,queue},
    priorWeight:8,maxShift:0.05,overall,byLeague,improvedEditions,
    passedDevelopmentCriterion:overall.all.bothLower && overall.covered.bothLower && improvedEditions>=3,rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new report path');
  const report=await evaluate();
  const body=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(report.overall));
}
