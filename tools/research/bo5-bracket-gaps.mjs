import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';
import {verifyPage} from './bo3-fresh-paired-source.mjs';
import {classify,feederOutcome,checkTime} from './bo5-finalist-routes.mjs';
import {mergeFinals,summarizeFinals} from './bo5-bracket-summary.mjs';

const inputs={
  summary:['.tools/s3-09-bo5-bracket-summary.json','3c6e2a384b13690d2fc1e038bea96a7020a22341311c632a3874027c3251fe43'],
  routes:['.tools/s3-09-bo5-finalist-routes.json','57b8e3945159a8d21dd842b3f303cf81f39693b31ca1b7e4d25ed6f65f46d92c'],
  split:['.tools/s3-09-bo5-incomplete-audit.json','d7b4f2f172f726ca62704f064171bef106af586645540eea07246be666706121'],
  feederHistory:['.tools/s3-09-series-five-history.json','d303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f'],
  clock:['.tools/bo5-wallachia-eeu-clock.json','5809f488ac533b5dd172df5aaff2bef928ee281e3ecbaed79e1243e65a5fbebb']
};
const query='SELECT match_id::text AS id,leagueid::text AS league,series_id::text AS series,start_time,duration FROM matches WHERE match_id=8669018163';
const one=rows=>{assert.equal(rows.length,1,'expected exactly one match');return rows[0];};
const iso=seconds=>new Date(seconds*1000).toISOString();
const seconds=date=>Date.parse(date)/1000;
const matchesFor=(valve,id)=>one(valve.series_infos.filter(s=>String(s.series_id)===id));
const nodeTeams=info=>[info.team_id_1,info.team_id_2].map(String).sort();

export function recoverClock(row,seriesInfo,last,knownLower,cutoff){
  assert.equal(row.id,knownLower.lastMap);
  assert.equal(row.id,String(last.match_id));
  assert.equal(row.series,String(seriesInfo.series_id));
  assert.equal(row.duration,last.duration);
  assert(Number.isSafeInteger(row.start_time) && row.start_time>=seriesInfo.start_time);
  const result=checkTime({end:row.start_time+row.duration},seriesInfo.start_time,cutoff);
  assert.equal(result.status,'verified');
  return {...result,mapStartedAt:iso(row.start_time),secondsBeforeFinal:cutoff-row.start_time-row.duration};
}

function recoverSplitFinal(target,valve,split,history,corpus,stage){
  assert.deepEqual(target.fragments,split.providers);
  assert.deepEqual(target.mapIds,split.maps);
  const [initial,resumed]=target.fragments.map(id=>matchesFor(valve,id));
  const official=[initial,resumed].flatMap(r=>r.match_ids.map(String)).filter(id=>!split.excludedLobbies.includes(id));
  assert.deepEqual(official,target.mapIds);
  assert.equal(initial.start_time,seconds(target.start));
  assert(initial.series_type===2 && resumed.series_type===2 && resumed.start_time>initial.start_time);
  assert.deepEqual(nodeTeams(initial),nodeTeams(resumed));
  const graph=classify(valve,String(resumed.series_id));
  assert.equal(graph.kind,'double_elimination');
  const feeds=graph.feeders.map(([node,branch])=>{
    const id=String(node.series_id), info=matchesFor(valve,id);
    const round=feederOutcome(node,info), verified=one(history.accepted.filter(r=>r.id===id));
    assert.equal(verified.league,target.league);
    assert.deepEqual(verified.teams.toSorted(),round.teams.toSorted());
    assert.deepEqual(verified.maps,round.ids);
    assert.equal(verified.winner,round.winner);
    const end=Number(BigInt(verified.end))/1e6;
    assert.equal(checkTime({end},info.start_time,initial.start_time).status,'verified');
    return {series:id,branch,winner:round.winner,teams:round.teams,start:info.start_time,end};
  });
  const [upper,lower]=feeds;
  assert(upper.branch==='upper' && lower.branch==='lower' && upper.end<lower.start);
  assert(lower.teams.includes(upper.teams.find(id=>id!==upper.winner)));
  assert.deepEqual([upper.winner,lower.winner].sort(),nodeTeams(resumed));
  const group=one(corpus.plans.flatMap(p=>p.groups).filter(g=>g.providerSeriesId===target.id));
  const first=one(group.maps.filter(m=>m.id===target.firstMap));
  const sides=new Map([[first.radiant,first.externalRadiant],[first.dire,first.externalDire]]);
  const [a,b]=[target.teamAId,target.teamBId].map(id=>sides.get(id));
  assert.deepEqual([a,b].sort(),nodeTeams(resumed));
  assert(first.startedAt===target.start && typeof target.teamAWon==='boolean' && Number.isFinite(target.probability));
  const probabilityUpper=a===upper.winner?target.probability:1-target.probability;
  return {evidence:{series:target.id,bracketSeries:String(resumed.series_id),start:target.start,
      feeders:feeds.map(f=>({series:f.series,branch:f.branch,winner:f.winner,endedAt:iso(f.end)}))},
    row:{series:target.id,edition:target.edition,stage,teamIdSource:'opendota',upper:upper.winner,lower:lower.winner,
      winner:target.teamAWon?a:b,completedBeforeFinal:true,probabilityUpper,source:'resumed_final_node'}};
}

async function run(){
  const [summary,routes,split,feederHistory,receipt]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  const [history,corpus]=await Promise.all(['history','corpus'].map(key=>pinned(...summary.inputs[key])));
  const leagues=['17765','18941','19089','19699','19247'];
  const bracketPins=Object.fromEntries(leagues.map(league=>[league,routes.sources[league].raw]));
  const brackets=new Map(await Promise.all(leagues.map(async league=>{
    const valve=await pinned(...bracketPins[league]);
    assert.equal(String(valve.info.league_id),league);
    return [league,valve];
  })));
  const gaps=summary.omissions.filter(r=>r.reason==='unverified_bracket');
  assert.equal(gaps.length,5);
  const target=one(history.rows.filter(r=>r.id==='954249'));
  const recovered=recoverSplitFinal(target,brackets.get(target.league),split.resumedFinal,feederHistory,corpus,
    one(gaps.filter(r=>r.series===target.id)).stage);
  const unresolved=gaps.filter(r=>r.series!==target.id).map(gap=>{
    const record=one(history.rows.filter(r=>r.id===gap.series));
    const valve=brackets.get(record.league);
    const info=matchesFor(valve,record.id);
    assert(info.series_type===2 && info.match_ids.length>0);
    assert.equal(valve.node_groups.length,0);
    return {...gap,league:record.league,listedByValve:true,nodeGroups:0};
  });
  const prior=one(summary.rows.filter(r=>!r.completedBeforeFinal));
  const route=one(routes.rows.filter(r=>r.series===prior.series)), valve=brackets.get(route.league);
  const lower=one(route.routes.filter(r=>r.route==='lower' && r.status==='end_unknown'));
  const info=matchesFor(valve,lower.series), graph=classify(valve,route.series);
  assert.equal(graph.kind,'double_elimination');
  const [node]=one(graph.feeders.filter(([,branch])=>branch==='lower'));
  const result=feederOutcome(node,info), clockRow=one(verifyPage(receipt,query));
  assert(clockRow.league===route.league && result.winner===lower.team);
  const clock=recoverClock(clockRow,info,result.last,lower,seconds(route.cutoff));
  const retained=summary.rows.flatMap(({sources,favorite,...row})=>sources.map(source=>({...row,source})));
  const rows=mergeFinals([...retained.map(r=>r.series===prior.series?{...r,completedBeforeFinal:true,
    source:'verified_lower_final_clock'}:r),recovered.row]);
  assert(rows.every(r=>r.completedBeforeFinal));
  assert.equal(rows.length,summary.rows.length+1);
  return {format:'bo5-bracket-gaps-v1',registration:'8a54396',independent:false,deployable:false,
    inputs:{...inputs,history:summary.inputs.history,corpus:summary.inputs.corpus},brackets:bracketPins,
    splitFinal:recovered.evidence,wallachiaClock:{series:route.series,lowerSeries:lower.series,
      lastMap:lower.lastMap,finalStart:route.cutoff,sourceFetchedAt:receipt.fetchedAt,...clock},
    unresolved,rows,summary:summarizeFinals(rows),byStage:Object.fromEntries(
      ['main','qualifier'].map(stage=>[stage,summarizeFinals(rows.filter(r=>r.stage===stage))]))};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
