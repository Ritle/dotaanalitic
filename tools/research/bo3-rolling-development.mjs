import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {archive,featureSnapshotReader} from './bo3-development-recency.mjs';
import {auditSeriesMembership,valveMembershipSource} from './series-membership-core.mjs';
import {evidenceMicros,priorSeries,replayRolling} from './bo3-rolling-core.mjs';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';

const pinnedStudy=['docs/evidence/s3-09-bo3-development-recency.json','67d7ae19b2078078876afcba390ab830ffcf5dcd5988259b1511aec039ee042b'];
const sha=b=>createHash('sha256').update(b).digest('hex');
const us=date=>BigInt(Date.parse(date))*1000n;
async function pinned([file,digest]){
  const bytes=await readFile(file);assert.equal(sha(bytes),digest,file);
  return JSON.parse(file.endsWith('.gz')?gunzipSync(bytes):bytes);
}
function metrics(rows,mode){
  const m=forecastMetrics(rows.map(r=>({probability:eloLink(r[mode].difference),teamAWon:r.teamAWon})));
  return {n:m.n,correct:m.correct,ties:m.ties,brier:m.brier,logLoss:m.logLoss};
}
export function summarize(rows){
  const ready=(r,mode)=>Number.isFinite(r[mode]?.difference);
  const common=rows.filter(r=>['baseline','conditional','documented'].every(k=>ready(r,k)));
  const added=rows.filter(r=>!ready(r,'baseline')&&ready(r,'conditional'));
  return {played:rows.length,paired:common.length,coverage:Object.fromEntries(['baseline','conditional','documented'].map(k=>[k,rows.filter(r=>ready(r,k)).length])),
    withPriorSeries:common.filter(r=>r.conditional.addedMaps>0).length,withTimelyEvidence:common.filter(r=>r.documented.addedMaps>0).length,
    pairedScores:Object.fromEntries(['baseline','conditional','documented'].map(k=>[k,metrics(common,k)])),
    newCoverage:metrics(added,'conditional')};
}
function acceptedUpdates(membership,groupById,auditById,archive,validIds){
  const eligible=[],held={};
  for(const row of membership.rows){
    if(!row.source)continue;
    const reasons=row.reasons.filter(reason=>reason!=='SOURCE_AFTER_CORPUS_SNAPSHOT');
    const group=groupById.get(row.providerSeriesId),audit=auditById.get(row.providerSeriesId);
    if(![1,3,5].includes(group.bestOf))reasons.push('FORMAT');
    if(audit.independence!=='exposed'||!audit.terminalObserved)reasons.push('NON_DEVELOPMENT_OR_INCOMPLETE');
    if(!group.maps.every(m=>validIds.has(m.id)))reasons.push('OUTSIDE_USABLE_HISTORY');
    if(reasons.length){for(const reason of new Set(reasons))held[reason]=(held[reason]??0)+1;continue;}
    const maps=group.maps.map(m=>archive.byId.get(m.id));
    const seriesKey='opendota:'+row.providerSeriesId;
    let completed=0n,confirmed=evidenceMicros(row.source.fetchedAt);
    for(const [i,m] of maps.entries()){
      const canonical=group.maps[i],outcome=canonical.outcome;
      assert.equal(m.seriesKey,seriesKey);assert.equal(m.payloadSha256,outcome.sourceEvidence.payloadSha256);
      assert.equal(m.teamAWon,outcome.teamAWon);assert.equal(canonical.radiant,outcome.teamAId);
      assert.equal(BigInt(m.startedAtUs),us(canonical.startedAt));assert.equal(BigInt(m.completedAtUs),us(outcome.completedAt));
      if(BigInt(m.completedAtUs)>completed)completed=BigInt(m.completedAtUs);
      for(const clock of [m.fetchedAtUs,m.labelVerifiedAtUs,m.completedAtUs])if(BigInt(clock)>confirmed)confirmed=BigInt(clock);
    }
    eligible.push({edition:row.source.valveLeagueId,seriesKey,maps,completed,confirmed,bestOf:group.bestOf,
      teamAId:group.teamAId,teamBId:group.teamBId,winnerTeamId:audit.observedWinnerTeamId,
      radiantByMap:new Map(group.maps.map(m=>[m.id,m.radiant]))});
  }
  const ids=eligible.flatMap(g=>g.maps.map(m=>m.matchId));assert.equal(new Set(ids).size,ids.length);
  return {eligible,held};
}
export async function evaluateRollingStudy(inspect){
  const study=await pinned(pinnedStudy),reference=await pinned(study.inputs.reference),corpus=await pinned(study.inputs.corpus);
  const exposure=await pinned(reference.inputs.exposure),valve=await pinned(reference.inputs.valve);
  const inventory=archive(await pinned(study.inputs.expanded));
  const original=await pinned(study.inputs.original);
  const originalMap=new Map(original.source.candidates.map(m=>[m.matchId,m]));
  const sources=Object.entries(valve).map(([edition,v])=>valveMembershipSource(Buffer.from(v.body),
    {file:edition,url:v.url,fetchedAt:v.fetchedAt,sha256:sha(v.body)},edition));
  const membership=auditSeriesMembership(corpus,exposure.result.ledger,sources);
  const groups=new Map(corpus.plans.flatMap(p=>p.groups).map(g=>[g.providerSeriesId,g]));
  const audits=new Map(corpus.audit.rows.map(g=>[g.providerSeriesId,g]));
  const targetMaps=new Set([...original.metadata,...inventory.metadata].filter(m=>Object.hasOwn(study.editions,m.leagueId)).map(m=>m.matchId));
  for(const s of sources)for(const node of s.rows)for(const id of node.mapIds)targetMaps.add(id);
  for(const g of groups.values())if(g.maps.some(m=>Object.hasOwn(study.editions,m.externalLeague)))for(const id of g.mapIds)targetMaps.add(id);
  const readBase=featureSnapshotReader(inventory,targetMaps);
  const byNode=new Map(reference.series.map(s=>[s.edition+'/'+s.nodeId,s]));
  const targets=new Map();
  for(const row of study.rows){
    if(!row.expanded)continue;
    const group=groups.get(row.seriesId),s=byNode.get(row.edition+'/'+row.nodeId);
    assert(s.membershipReasons.every(reason=>reason==='SOURCE_AFTER_CORPUS_SNAPSHOT'));
    assert.deepEqual(s.mapIds.toSorted(),group.mapIds.toSorted());
    const first=group.maps.toSorted((a,b)=>a.startedAt.localeCompare(b.startedAt))[0],m=inventory.byId.get(first.id);
    assert.equal(m.seriesKey,'opendota:'+row.seriesId);assert.equal(BigInt(m.startedAtUs),us(first.startedAt));
    const ordered=originalMap.get(first.id).players.toSorted((a,b)=>a.playerSlot-b.playerSlot);
    assert.deepEqual(ordered.map(p=>p.sourceAccountId),[...m.teamA,...m.teamB].map(p=>p.accountId));
    const teams=[group.teamAId,group.teamBId].sort((a,b)=>Number(a)-Number(b));
    assert(teams.includes(first.radiant));assert.equal(row.teamAWon,teams[0]===audits.get(row.seriesId).observedWinnerTeamId);
    const aRadiant=first.radiant===teams[0];
    const scenario={schemaVersion:1,cutoffAtUs:m.startedAtUs,targetMatchId:first.id,teamA:aRadiant?m.teamA:m.teamB,teamB:aRadiant?m.teamB:m.teamA,
      lineup:{basis:'actual_lineup_reconstructed',source:'verified-map-receipt:'+m.outcomeReceiptId,selectedAtUs:m.fetchedAtUs,
        revision:sha(JSON.stringify([first.id,m.teamA,m.teamB]))}};
    targets.set(row.seriesId,{...scenario,scenario,edition:row.edition,seriesKey:m.seriesKey,mapIds:s.mapIds});
  }
  // Only earlier complete tournament groups can contribute to any scheduled target.
  const last=[...targets.values()].sort((a,b)=>Number(BigInt(b.cutoffAtUs)-BigInt(a.cutoffAtUs)))[0];
  const otherIds=new Set(inventory.history.maps.filter(m=>!targetMaps.has(m.matchId)).map(m=>m.matchId));
  const tournamentHistory=featureSnapshotReader(inventory,otherIds)(last.scenario);
  const {eligible,held}=acceptedUpdates(membership,groups,audits,inventory,new Set(tournamentHistory.history.usedMatchIds));
  const rows=[];
  for(const old of study.rows){
    const {edition,seriesId,nodeId}=old,target=targets.get(seriesId);
    const row={edition,seriesId,nodeId};rows.push(row);
    if(!old.expanded){row.reasons=old.reasons;continue;}
    assert(target && target.edition===edition,'target binding');
    row.teamAWon=old.teamAWon;
    const base=readBase(target.scenario);
    const maps=base.history.usedMatchIds.map(id=>inventory.byId.get(id));
    row.baseline=replayRolling(maps,[],target,base.reasons);
    assert.equal(base.status,old.expanded.status);
    assert.equal(row.baseline.difference,base.features?.eloDifference??null,'Elo kernel mismatch');
    assert.equal(row.baseline.difference,old.expanded.difference??null,'frozen expanded Elo mismatch');
    const conditional=priorSeries(eligible,target,'at_completion'),documented=priorSeries(eligible,target,'archived_evidence');
    row.conditional=replayRolling(maps,conditional,target,base.reasons);
    row.documented=replayRolling(maps,documented,target,base.reasons);
    inspect?.({row,target,maps,conditional,documented,reasons:base.reasons});
  }
  const pooled=summarize(rows);assert.equal(pooled.played,144);assert.equal(pooled.paired,128);
  for(const metric of ['brier','logLoss','correct'])assert.equal(pooled.pairedScores.baseline[metric],study.pooled.scores.expanded[metric]);
  const editions=Object.fromEntries(Object.keys(study.editions).map(id=>[id,summarize(rows.filter(r=>r.edition===id))]));
  const improves=s=>['brier','logLoss'].every(k=>s.pairedScores.conditional[k]<s.pairedScores.baseline[k]);
  return {format:'bo3-rolling-development-v1',purpose:'development_only',independent:false,deployable:false,preregistration:'0cebe96',
    inputs:{study:pinnedStudy,...study.inputs,exposure:reference.inputs.exposure,valve:reference.inputs.valve},
    availability:{conditional:'max_verified_map_completion_assumed',documented:'max_series_completion_valve_receipt_map_receipts_and_label_verification_for_updates_only'},
    eligibleGroups:eligible.map(g=>({edition:g.edition,seriesKey:g.seriesKey,mapIds:g.maps.map(m=>m.matchId),completedUs:String(g.completed),confirmedUs:String(g.confirmed)})),
    heldReasonCounts:held,pooled,editions,replicationCriterionMet:improves(pooled)&&Object.values(editions).filter(improves).length>=2,rows};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [path]=process.argv.slice(2);assert(path);
  const report=await evaluateRollingStudy();await writeFile(path,JSON.stringify(report,null,2)+'\n',{flag:'wx'});console.log(report.pooled);
}
