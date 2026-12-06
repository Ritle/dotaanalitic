import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createV1FeatureBuilder,V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {decodeHistory} from './dl30-shared-history.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const order=(a,b)=>BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0;
const pins={
  pairs:['.tools/dl30-round2-first-pairing-review-r1.json','f4f6f9fa26931fffbe86cf3bc1e88517515751fa1efdebba1762bed4d7275bb0'],
  bindings:['.tools/dl30-round2-bindings-audit-r1.json','b5334e6a4bd9caf4e5abdd643585e25efc1d383c0c7516ae3c7cd7fef04488a9'],
  observations:['.tools/dl30-round2-observations-audit-r1.json','32e7c398c56b0847842687efb71369dc3930b8341a72f8a57e8c74f5d8aec9d2'],
  previous:['.tools/dl30-round2-input-audit-r2.json','934f17e507ca0bc1d3f5ee857b46729ac633f65bc89c78922a69153e1d8b1ec1'],
  oldSelection:['.tools/dl30-round2-input-audit-r1.json','eddfce3210c08de52ddebba2608d798c6ee8413f0421dbe12c2a63794ff168ed'],
  history:['.tools/dl30-preparation-history-r1.json.gz','8b3fb64b909ea08839af83ea0c66b73760dc4dfa4ee1035184d39093571055cb'],
  spec:['docs/evidence/s3-09-direct-elo-bo3-spec.json','2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f'],
  quality:['docs/evidence/s3-09-bo3-v2-summary.json','3c27e1582d9a112e35e9ff83109f4f9c285d5f292aa4b1e70bb74df1f4039710']
};

/** Use only the exact owner bindings referenced by the original saved page. */
export function selectSnapshotLineups(meeting,bindings,observation,cutoff){
  assert.equal(evidenceMicros(observation.observedAt),evidenceMicros(cutoff),'OBSERVATION_CUTOFF_MISMATCH');
  assert.equal(meeting.teams.length,2);
  assert.equal(new Set(meeting.teams.map(t=>t.id)).size,2,'LINEUP_IDENTITY_CONFLICT');
  assert.deepEqual(observation.opponents.map(t=>t.providerTeamId).sort(),meeting.teams.map(t=>t.id).sort(),'PAGE_BINDING_MISMATCH');
  const selected=meeting.teams.map(team=>{
    const observed=observation.opponents.find(side=>side.providerTeamId===team.id);
    assert(observed.lineupReady&&observed.rosterAvailable&&observed.bindingId===team.bindingId,'PAGE_BINDING_MISMATCH');
    const matches=bindings.filter(b=>b.id===team.bindingId&&b.providerTeamId===team.id);
    assert.equal(matches.length,1,'BINDING_NOT_UNIQUE');
    const [binding]=matches;
    assert(evidenceMicros(binding.recordedAt)<evidenceMicros(cutoff),'BINDING_NOT_BEFORE_SNAPSHOT');
    assert(binding.usable&&binding.players.length===5&&binding.players.every(p=>p.identityStatus==='verified'),'LINEUP_UNCONFIRMED');
    assert.deepEqual(binding.players.map(p=>[p.id,p.accountId]).sort(),team.players.map(p=>[p.id,p.accountId]).sort(),'SELECTED_ACCOUNTS_CHANGED');
    return binding;
  });
  const players=selected.flatMap(b=>b.players);
  assert(new Set(selected.map(b=>b.teamId)).size===2&&['playerId','accountId'].every(key=>
    players.every(p=>/^[1-9]\d*$/.test(p[key]))&&new Set(players.map(p=>p[key])).size===10),'LINEUP_IDENTITY_CONFLICT');
  return selected.toSorted((a,b)=>order(a.teamId,b.teamId));
}

export async function auditFixedSnapshot(){
  const bytes=Object.fromEntries(await Promise.all(Object.entries(pins).map(async([name,[path,digest]])=>{
    const value=await readFile(path);assert.equal(sha(value),digest,path);return [name,value];
  })));
  const {pairs,bindings,observations,previous,oldSelection,spec,quality}=Object.fromEntries(Object.entries(bytes)
    .filter(([name])=>name!=='history').map(([name,value])=>[name,JSON.parse(value)]));
  const frozen=decodeHistory(bytes.history),history=frozen.history;
  assert.equal(frozen.candidate,spec.candidateId);
  assert.equal(quality.status,'failed','Quality evidence changed; review the audit contract');
  assert.equal(pairs.firstPaired.id,'178');
  const at=pairs.firstPaired.recordedAt,cutoff=evidenceMicros(at);
  assert(evidenceMicros(pairs.firstPaired.fetchedAt)<=cutoff);
  assert(evidenceMicros(frozen.frozenAt)<cutoff&&BigInt(history.snapshotAtUs)<cutoff);
  assert.equal(spec.candidate.minCompletedProMapsPerPlayer,V1_FEATURE_POLICY.minCompletedProMapsPerPlayer);
  for(const key of ['initialRating','k','scale'])assert.equal(spec.candidate[key],V1_FEATURE_POLICY[key]);
  const featureSource=await readFile('packages/prediction/src/v1-features.ts');
  assert.equal(sha(featureSource),spec.sources.find(s=>s.path==='packages/prediction/src/v1-features.ts').sha256);
  createV1FeatureBuilder(history); // Validate clocks against the original frozen inventory first.
  assert(history.identities.every(i=>evidenceMicros(i.fetchedAt)<=BigInt(history.snapshotAtUs)));
  assert(history.maps.every(m=>m.isPro&&BigInt(m.completedAtUs)<cutoff&&BigInt(m.startedAtUs)<cutoff));
  const maps=new Map(history.maps.map(m=>[m.matchId,m]));
  const builders=new Map();
  function assess(meeting,selected,assessmentAt){
    const point=evidenceMicros(assessmentAt);
    if(!builders.has(assessmentAt))builders.set(assessmentAt,createV1FeatureBuilder({...history,snapshotAtUs:String(point)}));
    const ordered=selected.toSorted((a,b)=>order(a.teamId,b.teamId));
    const selectedAt=ordered.reduce((max,b)=>evidenceMicros(b.recordedAt)>max?evidenceMicros(b.recordedAt):max,0n);
    const feature=builders.get(assessmentAt)({schemaVersion:1,targetMatchId:null,cutoffAtUs:String(point),
      teamA:ordered[0].players.map(({playerId,accountId})=>({playerId,accountId})),
      teamB:ordered[1].players.map(({playerId,accountId})=>({playerId,accountId})),
      lineup:{basis:'expected',source:'expected_roster_catalogue_bindings',revision:ordered.map(b=>b.id).join('/'),selectedAtUs:String(selectedAt)}});
    assert.equal(feature.predictionStatus,'unavailable');assert.equal(feature.teamAWinProbability,null);
    const players=ordered.flatMap(binding=>binding.players.map(player=>{
      const state=[...feature.teamA,...feature.teamB].find(p=>p.playerId===player.playerId&&p.accountId===player.accountId);
      const mapIds=feature.history.usedMatchIds.filter(id=>[...maps.get(id).teamA,...maps.get(id).teamB]
        .some(p=>p.playerId===player.playerId&&p.accountId===player.accountId));
      assert.equal(new Set(mapIds).size,mapIds.length);
      assert.equal(mapIds.length,state.maps,'Independent per-account map count differs');
      const providerPlayer=meeting.teams.find(t=>t.id===binding.providerTeamId).players.find(p=>p.id===player.id);
      return {team:binding.providerTeamId,name:providerPlayer.name,accountId:player.accountId,playerId:player.playerId,
        maps:state.maps,missingToMinimum:Math.max(0,V1_FEATURE_POLICY.minCompletedProMapsPerPlayer-state.maps),
        identityIssue:state.reason,identityProofIds:state.identityProofIds,eligibleMapIds:mapIds};
    }));
    return {at:assessmentAt,bindings:ordered.map(b=>({id:b.id,team:b.providerTeamId,selectedAt:b.recordedAt,revision:b.revision})),
      status:feature.status,reasons:feature.reasons,playersMeetingMinimum:feature.coverage.playersMeetingMinimum,
      minimumMaps:feature.coverage.minimumPlayerMaps,featureFingerprint:feature.fingerprint,
      eligibleHistoryMaps:feature.history.usedMatchIds.length,players,assumptions:feature.assumptions};
  }
  function compare(actual,expected){
    assert.equal(actual.at,expected.at);assert.equal(actual.status,expected.status);
    assert.deepEqual(actual.reasons,expected.reasons);
    const projection=rows=>rows.map(p=>[p.team,p.accountId,p.maps,p.identityIssue]).sort();
    assert.deepEqual(projection(actual.players),projection(expected.players),'PC1 archived counts differ');
  }
  assert.equal(pairs.meetings.length,12);assert.equal(new Set(pairs.meetings.map(m=>m.id)).size,12);
  const rows=pairs.meetings.map(meeting=>{
    const saved=observations.rows.filter(o=>o.providerMatchId===meeting.id&&o.scheduleObservationId==='178');
    assert.equal(saved.length,1);
    assert.equal(saved[0].providerTournamentId,pairs.stage);
    assert.equal(saved[0].scheduleSha256,pairs.firstPaired.sha256);
    assert.equal(saved[0].sourceFetchedAt,pairs.firstPaired.fetchedAt);
    const selected=selectSnapshotLineups(meeting,bindings,saved[0],at),first=assess(meeting,selected,at);
    const prior=previous.rows.find(r=>r.meeting===meeting.id);compare(first,prior.first);
    const late=prior.revised?prior.revised.bindings.map(id=>bindings.find(b=>b.id===id)):null;
    const later=late?assess(meeting,late,prior.revised.at):null;
    if(later){assert(late.some(b=>evidenceMicros(b.recordedAt)>cutoff));compare(later,prior.revised);}
    return {meeting:meeting.id,teams:meeting.teams.map(t=>t.name),scheduledAt:meeting.scheduledAt,
      candidate:spec.candidateId,first,later:later?{...later,availableAtRequestedSnapshot:false,basis:'late_roster_revision_same_frozen_history'}:null,
      olderHistorySelection:{historyMaps:oldSelection.historyMaps,...Object.fromEntries(['status','playersMeetingMinimum','minimumMaps']
        .map(key=>[key,oldSelection.rows.find(r=>r.meeting===meeting.id).first[key]]))},
      forecast:{status:'unavailable',teamAWinProbability:null,reasons:['CANDIDATE_FAILED_INDEPENDENT_QUALITY_GATE','NO_ISSUED_FORECAST_IN_THIS_AUDIT']}};
  });
  return {format:'dl30-round2-fixed-snapshot-coverage-v1',assignee:'PC2',codeBase:'1fabba8460174533bcd67fc33068aaaa2e6d2652',
    scriptSha256:sha(await readFile(fileURLToPath(import.meta.url))),featureSourceSha256:sha(featureSource),nodeVersion:process.version,
    purpose:'retrospective_replay_of_saved_pre_series_inputs_only',providerRequests:0,workingDatabaseWrites:0,forecastIssued:false,
    snapshot:{id:'178',recordedAt:at,fetchedAt:pairs.firstPaired.fetchedAt,sha256:pairs.firstPaired.sha256},
    candidate:{id:spec.candidateId,specSha256:pins.spec[1],policy:spec.candidate,qualityStatus:'failed_historical_v2',
      qualitySummarySha256:pins.quality[1],independentResultSha256:quality.resultSha256,deployable:false},
    history:{revision:1,artifactSha256:pins.history[1],frozenAt:frozen.frozenAt,snapshotAtUs:history.snapshotAtUs,
      maps:history.maps.length,identityEvidence:history.identities.length,sourceFingerprint:history.sourceFingerprint,
      laterReviewOfAlreadyArchivedFacts:true,prospectiveAccuracyClaim:false},sources:pins,
    summary:{meetings:rows.length,inputsReadyAtSnapshot:rows.filter(r=>r.first.status==='ready').length,
      playerSlots:120,slotsMeetingMinimum:rows.reduce((n,r)=>n+r.first.playersMeetingMinimum,0),
      laterRosterRevisionMeetings:rows.filter(r=>r.later).length,probabilitiesIssued:0},rows};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [output,...extra]=process.argv.slice(2);assert(output&&!extra.length,'Expected one new report path');
  const result=await auditFixedSnapshot(),body=JSON.stringify(result,null,2)+'\n';
  await writeFile(output,body,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(body),...result.summary}));
}
