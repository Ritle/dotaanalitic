import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {frozenExposures} from './bo3-independent-capacity.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';
import {pinned,sha} from './research-inputs.mjs';

const DIR='.tools/epl-monitor-preparation/', league='15689', account='157475523', seriesIds=['801660','801678'];
const inputs={
  targets:[DIR+'kuala-20261210-opening-evidence-final.json','847093a146fe3cc5953d6cdfa403cfea394dacd785d20da67d321f44861bde40'],
  scope:[DIR+'bo3-whole-edition-capacity-final.json','901c8edae10b77ae1914f3295c8e2dd5287501909e28d8ebc5b6244a357fe166'],
  earlier:['.tools/panel503-s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925'],
  local:[DIR+'pc1-bo3-20261210-id-inventory.json','48db21a64a226094bd1fced28d3a3af919c0fcf6578a9f147977ea0fe5414663'],
  registry:[DIR+'kuala-20261210-series-exclusion-snapshot.json','047086de142b60ad39a2ecd00662aaaa2e4a9f0246273cefca1f437fc3ed77a3'],
  openDota:[DIR+'kuala-20261210-15689-opendota.json','aa36d43f7876a5b223975846f182507bbf79f9963b13690699fe86b850963ed0'],
  valve:[DIR+'kuala-20261210-15689-valve.json','dee5988c2e082aba96c19fbde6139f673663cdd1bac8128f25ca6af984151118']
};
const id=x=>typeof x==='string'&&/^[1-9]\d{0,18}$/.test(x);
const numericTime=x=>Number.isSafeInteger(x)&&x>0;
const sort=x=>[...x].sort();
function one(list,test){const a=list.filter(test);assert.equal(a.length,1,'expected one native record');return a[0];}
function normalizedTeams(teams){
  assert(teams.length===2&&teams.every(id)&&teams[0]!==teams[1],'invalid native opponents');
  return sort(teams);
}
function inventories(input){
  return Object.fromEntries(['mapIds','openDotaSeriesIds'].map(k=>[k,new Set(input[k])]));
}

/** One sibling hit or cutoff failure excludes the entire preceding series. */
export function assessHistorySeries({seriesId,leagueId,account,rows,record,node,cutoff,exclusions,targetLeagues}){
  assert(id(seriesId)&&id(leagueId)&&id(account)&&numericTime(cutoff));
  assert.equal(record.seriesId,seriesId); assert.equal(node.seriesId,seriesId);
  assert(node.started===true&&node.complete===true&&id(node.nodeId),'native node not completed');
  const validCounts={1:[2,3],2:[3,4,5]};
  assert(validCounts[record.type]?.includes(rows.length),'invalid completed BO series size');
  const teamIds=normalizedTeams(record.teamIds);
  assert.deepEqual(normalizedTeams(node.teamIds),teamIds);
  const ordered=[...rows].sort((a,b)=>a.start_time-b.start_time);
  const mapIds=ordered.map(r=>r.match_id);
  assert(mapIds.every(id)&&new Set(mapIds).size===mapIds.length,'duplicate or invalid map');
  assert.deepEqual(record.mapIds,mapIds,'native catalogue maps differ');
  assert.deepEqual(node.mapIds,mapIds,'native node maps differ');
  assert.equal(record.startedAt,ordered[0].start_time);
  const members=ordered.map((r,i)=>{
    assert(r.series_id===seriesId&&r.leagueid===leagueId&&r.series_type===record.type&&
      ['premium','professional'].includes(r.tier),'invalid professional map provenance');
    const teams=normalizedTeams([r.radiant_team_id,r.dire_team_id]);
    assert.deepEqual(teams,teamIds,'opponents differ across maps');
    assert(numericTime(r.start_time)&&numericTime(r.duration)&&(!i||r.start_time>=ordered[i-1].start_time+ordered[i-1].duration),
      'invalid or overlapping map clocks');
    assert(lineup(r.slots??[]),'unverified numeric slots');
    const participant=r.slots.find(x=>x.account_id===account);
    return {matchId:r.match_id,startedAt:r.start_time,completedAt:r.start_time+r.duration,accountSlot:participant?.player_slot??null};
  });
  const completedAt=members.at(-1).completedAt;
  const hits=Object.fromEntries(Object.entries(exclusions).flatMap(([k,v])=>{
    const series=v.openDotaSeriesIds.has(seriesId), maps=mapIds.filter(x=>v.mapIds.has(x));
    return series||maps.length?[[k,{series,maps}]]:[];
  }));
  const reasons=[];
  if(targetLeagues.has(leagueId))reasons.push('target_edition');
  if(Object.keys(hits).length)reasons.push('inventory_overlap');
  if(completedAt>=cutoff)reasons.push('whole_series_not_strictly_earlier');
  return {seriesId,nativeNodeId:node.nodeId,bestOf:record.type===1?3:5,maps:members,completedAt,hits,reasons,
    countableEarlierParticipationMaps:reasons.length?0:members.filter(m=>m.accountSlot!==null).length};
}

async function audit(output){
  const [values,frozen]=await Promise.all([
    Promise.all(Object.entries(inputs).map(async([k,v])=>[k,await pinned(...v)])),frozenExposures()
  ]);
  const {targets,scope,earlier,local,registry,openDota,valve}=Object.fromEntries(values);
  assert.equal(valve.leagueId,league);
  assert.equal(valve.endpoint,'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001');
  assert.equal(openDota.endpoint,'https://api.opendota.com/api/explorer');
  assert(valve.series.length===seriesIds.length&&valve.nodes.length===seriesIds.length);
  assert(openDota.rows.every(m=>m.total===openDota.rows.length&&seriesIds.includes(m.series_id)));
  assert(new Set(openDota.rows.map(m=>m.match_id)).size===openDota.rows.length);
  assert(local.registry.revisions.every(r=>registry.revisions.includes(r))&&registry.observedAt>=local.registry.observedAt,
    'shared registry predates the older reconciliation');
  assert(targets.rows.length===3&&targets.rows.every(r=>r.opening.includes(account)&&
    Object.values(r.dpc).every(d=>d.tenVerified&&d.members.some(p=>p.account===account&&p.playerId))));
  const candidateCutoff=Math.min(...targets.rows.map(r=>Date.parse(r.cutoff)/1000));
  const targetLeagues=new Set(scope.editions.map(e=>e.leagueId));
  const priorMaps=new Set(earlier.metadata.rows.map(m=>m.match_id));
  const priorSeries=new Set(earlier.metadata.rows.map(m=>m.series_id));
  const exclusions={registry:inventories(registry.inventory),localMain:inventories(local.localMain),
    localEpl:inventories(local.localEpl),frozen,earlierInventory:inventories(earlier.inventory),
    previousArchiveTargets:{mapIds:priorMaps,openDotaSeriesIds:priorSeries}};
  const series=seriesIds.map(seriesId=>assessHistorySeries({seriesId,leagueId:league,account,
    rows:openDota.rows.filter(r=>r.series_id===seriesId),record:one(valve.series,r=>r.seriesId===seriesId),
    node:one(valve.nodes,r=>r.seriesId===seriesId),cutoff:candidateCutoff,exclusions,targetLeagues}));
  const old=sort(one(targets.rows,r=>Date.parse(r.cutoff)/1000===candidateCutoff).witnesses[account]);
  assert(targets.rows.every(r=>JSON.stringify(sort(r.witnesses[account]))===JSON.stringify(old)));
  assert(old.every(id=>series.some(s=>s.maps.some(m=>m.matchId===id&&m.accountSlot!==null))));
  const extra=series.flatMap(s=>s.maps.filter(m=>m.accountSlot!==null&&!old.includes(m.matchId)).map(m=>m.matchId));
  const count=series.reduce((n,s)=>n+s.countableEarlierParticipationMaps,0);
  const report={format:'bo3-kuala-background-membership-audit-v1',leagueId:league,account,
    inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,v]])=>[k,v])),
    registry:{observedAt:registry.observedAt,revisions:registry.revisions.length},series,
    priorWitnessMapIds:old,newWitnessMapIds:extra,minimumPerPlayer:targets.historyMinimumPerPlayer,
    countableEarlierParticipationMaps:count,participationMinimumReached:count>=targets.historyMinimumPerPlayer,
    cutoffs:targets.rows.map(({meetingId,cutoff})=>({meetingId,cutoff})),
    historicalAvailabilityBasis:'retrospective_event_times_only',pandaScoreMeetingLink:null,
    historyOutcomeVerificationPerformed:false,eloHistoryUpdated:false,targetOutcomesRead:false,
    independentlyAdmitted:0,registrationPerformed:false,scoringPerformed:false};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(output,json,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(json),count,extra,series:series.map(s=>({id:s.seriesId,bestOf:s.bestOf,
    maps:s.maps.length,completedAt:new Date(s.completedAt*1000).toISOString(),reasons:s.reasons}))}));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [output,...extra]=process.argv.slice(2);
  assert(output&&!extra.length,'Expected a new local report path');
  await audit(output);
}
