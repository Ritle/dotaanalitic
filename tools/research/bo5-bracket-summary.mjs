import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';
import {summarize} from './bo5-upper-bracket-comparison.mjs';

const inputs={
  expanded:['.tools/s3-09-bo5-expanded-brackets.json','4f8dcff38ba47f641f39850946eeef07cfecd75b5f1318b63b8ec264aa7a3112'],
  history:['.tools/s3-09-bo5-history-replay.json','bf1d9645f3c8d2686bb84a6820e99a174ed73321bfcf3d491af7d699f8eeb90a'],
  historical:['.tools/bo5-seven-historical-upper.json','8297f1060bc1aa2f43947577471220abf94a04df0e439423ebbddf54efcb7bdb'],
  placements:['.tools/bo5-four-champion-routes.json','42095ee6de839bb8f85d1393f9b7f3734e833bf3e3153f4b49b6a452af1f915e'],
  routes:['.tools/s3-09-bo5-finalist-routes.json','57b8e3945159a8d21dd842b3f303cf81f39693b31ca1b7e4d25ed6f65f46d92c'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a']
};
// Same edition classification as bo5-reconciled-replay.mjs.
const qualificationLeagues=new Set(['19089','19090','19245','19246','19247','19248','19699']);
const stages=['main','qualifier'];
const stageFor=league=>qualificationLeagues.has(league)?'qualifier':'main';
const one=items=>{assert.equal(items.length,1,'expected one matching series');return items[0];};

export function mergeFinals(candidates) {
  const series=new Map();
  for(const {source,...row} of candidates){
    assert(/^[1-9]\d*$/.test(row.series) && stages.includes(row.stage));
    assert(['opendota','pandascore'].includes(row.teamIdSource));
    assert(row.upper && row.lower && row.upper!==row.lower);
    assert(row.winner===row.upper || row.winner===row.lower);
    const probability=row.probabilityUpper;
    assert(probability===null || (Number.isFinite(probability) && probability>=0 && probability<=1));
    const previous=series.get(row.series);
    if(previous){
      for(const field of ['stage','teamIdSource','upper','lower','winner','completedBeforeFinal','probabilityUpper']){
        assert.equal(previous[field],row[field],row.series+' disagrees on '+field);
      }
      previous.sources.push(source);
    }else{
      const favorite=probability===null || probability===0.5?null:probability>0.5?row.upper:row.lower;
      series.set(row.series,{...row,favorite,sources:[source]});
    }
  }
  return [...series.values()].sort((a,b)=>a.series.length-b.series.length || a.series.localeCompare(b.series));
}

export function summarizeFinals(rows){
  const paired=rows.filter(r=>r.probabilityUpper!==null);
  const upperWins=rows.filter(r=>r.upper===r.winner).length;
  return {finals:rows.length,upperWins,lowerWins:rows.length-upperWins,
    paired:summarize(paired),disagreements:summarize(paired.filter(r=>r.favorite && r.favorite!==r.upper))};
}

function earlierFinals(expanded,history,routes){
  const current=id=>one(history.rows.filter(r=>r.id===id));
  const comparisons=expanded.rows.map(r=>{
    const h=current(r.series);
    const prior=routes.rows.find(t=>t.series===r.series);
    const latest=expanded.recovered.find(t=>t.series===r.series);
    const lower=latest?.routes[1].winner??prior?.routes.find(t=>t.route==='lower')?.team;
    assert.equal(h.league,r.league);
    assert(latest || prior?.bothVerified);
    return {series:r.series,edition:r.edition,stage:stageFor(r.league),upper:r.upper,lower,winner:r.winner,
      teamIdSource:'opendota',completedBeforeFinal:true,probabilityUpper:r.probabilityUpper,source:'paired_comparison'};
  });
  const recovered=expanded.recovered.filter(r=>r.kind!=='separate_semifinals').map(r=>{
    const h=current(r.series), [upper,lower]=r.routes.map(t=>t.winner);
    assert.deepEqual([upper,lower].sort(),[h.teamAId,h.teamBId].sort());
    assert(r.routes.every(t=>t.league===h.league && t.end<r.cutoff));
    assert.equal(Date.parse(h.start)/1000,r.cutoff);
    assert.equal(h.probability,r.elo);
    const probabilityUpper=r.elo===null?null:upper===h.teamAId?r.elo:1-r.elo;
    assert.equal(typeof h.teamAWon,'boolean');
    return {series:r.series,edition:h.edition,stage:stageFor(h.league),upper,lower,winner:h.teamAWon?h.teamAId:h.teamBId,
      teamIdSource:'opendota',completedBeforeFinal:true,probabilityUpper,source:r.kind};
  });
  return [...comparisons,...recovered];
}

function incompleteClock(routes,history,corpus){
  const target=one(routes.rows.filter(r=>r.kind==='double_elimination' && !r.bothVerified));
  const h=one(history.rows.filter(r=>r.id===target.series));
  const group=one(corpus.plans.flatMap(p=>p.groups).filter(g=>g.providerSeriesId===target.series));
  const audit=one(corpus.audit.rows.filter(a=>a.providerSeriesId===target.series));
  const first=one(group.maps.filter(m=>m.id===h.firstMap));
  assert(group.bestOf===5 && audit.terminalObserved && audit.independence==='exposed');
  assert(first.startedAt===target.cutoff && target.league===h.league && target.cutoff===h.start);
  assert.equal(h.teamAWon,h.teamAId===audit.observedWinnerTeamId);
  const teams=new Map([[first.radiant,first.externalRadiant],[first.dire,first.externalDire]]);
  const [a,b]=[h.teamAId,h.teamBId].map(id=>teams.get(id));
  assert.deepEqual([a,b].sort(),target.teams.toSorted());
  const upper=one(target.routes.filter(r=>r.route==='upper' && r.status==='verified')).team;
  const lower=one(target.routes.filter(r=>r.route==='lower' && r.status==='end_unknown' && r.endedAt===null)).team;
  assert(audit.observedWinnerTeamId===h.teamAId || audit.observedWinnerTeamId===h.teamBId);
  assert(target.teams.includes(upper) && target.teams.includes(lower) && Number.isFinite(h.probability));
  return {series:target.series,edition:target.edition,stage:stageFor(target.league),upper,lower,
    winner:teams.get(audit.observedWinnerTeamId),teamIdSource:'opendota',completedBeforeFinal:false,
    probabilityUpper:upper===a?h.probability:1-h.probability,source:'lower_final_end_unknown'};
}

async function run(){
  const [expanded,history,historical,placements,routes,corpus]=await Promise.all(Object.values(inputs).map(p=>pinned(...p)));
  const old=earlierFinals(expanded,history,routes);
  const omega=one(historical.rows.filter(r=>r.status==='development_scored'));
  const {final,upper,lower}=omega.results;
  assert(placements.rows.every(r=>r.championRoute==='upper' || r.championRoute==='lower'));
  const modern=mergeFinals(old);
  const historicalRows=[
    {series:omega.series,edition:omega.edition,stage:'main',upper:upper.winner,lower:lower.winner,winner:final.winner,
      teamIdSource:'opendota',completedBeforeFinal:true,probabilityUpper:null,source:'registered_development_maps'},
    ...placements.rows.map(r=>({series:r.series,edition:r.event,stage:'main',upper:r.upperTeamId,lower:r.lowerTeamId,
      winner:r.championId,teamIdSource:'pandascore',completedBeforeFinal:true,probabilityUpper:null,
      source:'historical_standings_and_bracket'}))
  ];
  // These historical rows use mixed provider namespaces, so the series must be disjoint.
  assert(historicalRows.every(r=>!modern.some(m=>m.series===r.series)));
  assert.deepEqual(summarizeFinals(modern).paired,expanded.all);
  const rows=mergeFinals([...old,...historicalRows,incompleteClock(routes,history,corpus)]);
  const timed=rows.filter(r=>r.completedBeforeFinal);
  const byStage=series=>Object.fromEntries(stages.map(stage=>[stage,summarizeFinals(series.filter(r=>r.stage===stage))]));
  const covered=new Set(rows.map(r=>r.series));
  const omissions=history.rows.filter(r=>!covered.has(r.id)).map(r=>{
    const kind=routes.rows.find(t=>t.series===r.id)?.kind??expanded.recovered.find(t=>t.series===r.id)?.kind;
    return {series:r.id,edition:r.edition,stage:stageFor(r.league),reason:kind==='non_final'?'earlier_round':
      ['other_format','separate_semifinals'].includes(kind)?'separate_semifinals':'unverified_bracket'};
  });
  return {format:'bo5-bracket-summary-v1',registration:'ca63396',independent:false,deployable:false,inputs,
    duplicatesMerged:old.length-modern.length,rows,omissions,
    verifiedTiming:{...summarizeFinals(timed),byStage:byStage(timed)},
    allKnownRoutes:{...summarizeFinals(rows),byStage:byStage(rows)}};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
