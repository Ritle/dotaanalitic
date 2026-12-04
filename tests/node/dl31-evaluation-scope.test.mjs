import assert from 'node:assert/strict';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {checkDl31EvaluationCohort,prepareDl31EvaluationScope} from '../../tools/research/prepare-dl31-evaluation-scope.mjs';

const digest = name=>sha('synthetic '+name);
const key = value=>JSON.stringify(['opendota',value]);
function reportFixture() {
  return {format:'dl31-final-slot-reconciliation-v1',receiptSha256:digest('receipt'),leagueId:'900',
    missingStages:[],unregisteredPandaScoreMeetings:[],unboundValveNodes:[],unmatchedFirstArchiveMapIds:[],
    denominatorVerified:true,playedMapCount:5,
    firstArchiveSha256:digest('first'),valveManifestSha256:digest('valve'),scheduleSha256:digest('schedule'),
    finalManifestSha256:digest('final'),exposure:{registeredSha256:digest('registered'),shared:{
      inventorySha256:digest('inventory'),revisions:[digest('shared')]}},evaluationAllowed:false,
    slots:[
      {slot:'group',pandaScoreMeetingId:'41',bestOf:2,mapIds:['500','501'],valveNodeId:'555',openDotaSeriesId:'800',
        membershipConfirmed:true,technicalNoMaps:false,status:'excluded_whole_series',reasons:[]},
      {slot:'semifinal',pandaScoreMeetingId:'42',bestOf:3,mapIds:['502','503','504'],valveNodeId:'556',openDotaSeriesId:null,
        membershipConfirmed:true,technicalNoMaps:false,status:'bound_native_series',reasons:[]},
      {slot:'final',pandaScoreMeetingId:'43',bestOf:5,mapIds:[],valveNodeId:null,openDotaSeriesId:null,
        membershipConfirmed:false,technicalNoMaps:true,status:'technical_no_maps',reasons:[]}
    ]};
}

function cohortFixture(scope) {
  const rows = scope.playedMapIds.map(matchId=>({matchId,eventId:scope.leagueId,inDenominator:true,
    pairedEligible:!scope.requiredExposure.mapIds.includes(matchId),
    seriesKey:scope.requiredExposure.mapIds.includes(matchId)?key('800'):key('801')}));
  return {format:'conditional-evaluation-cohort-v1',syntheticOnly:true,window:scope.window,scope:[{leagueId:scope.leagueId}],
    denominatorComplete:true,counts:{knownPossibleMaps:5,verifiedProDenominator:5,pairedMaps:3,pairedSeries:1},
    pairedCoverage:3/5,pairedMapIds:['502','503','504'],rows,evaluationAllowed:false};
}

test('preserves excluded played maps in coverage and marks both maps as required exclusions',()=>{
  const scope = prepareDl31EvaluationScope(reportFixture(),digest('report'));
  assert.deepEqual(scope.playedMapIds,['500','501','502','503','504']);
  assert.deepEqual(scope.candidatesForFeaturePreparation,['502','503','504']);
  assert.deepEqual(scope.requiredExposure,{sourceSha256:digest('report'),mapIds:['500','501'],seriesKeys:[key('800')]});
  assert.equal(scope.series[1].seriesKey,null);
  assert.deepEqual(checkDl31EvaluationCohort(scope,cohortFixture(scope)),{
    status:'cohort_scope_verified',receiptSha256:scope.receiptSha256,reportSha256:digest('report'),
    playedMapCount:5,pairedMaps:3,pairedSeries:1,pairedCoverage:3/5,syntheticOnly:true,evaluationAllowed:false
  });
});

test('rejects incomplete or inconsistent slot and map reports',()=>{
  const report = reportFixture();
  report.unmatchedFirstArchiveMapIds=['666'];
  assert.throws(()=>prepareDl31EvaluationScope(report,digest('report')),/dl31_played_map_denominator_unverified/);
  report.unmatchedFirstArchiveMapIds=[];
  report.slots[1].mapIds[0]='501';
  assert.throws(()=>prepareDl31EvaluationScope(report,digest('report')),/dl31_duplicate_played_map/);
  report.slots[1].mapIds[0]='502';
  report.playedMapCount=4;
  assert.throws(()=>prepareDl31EvaluationScope(report,digest('report')),/dl31_played_map_count_mismatch/);
});

test('rejects lost denominator maps, excluded paired cards and partial or conflicting series',()=>{
  const scope = prepareDl31EvaluationScope(reportFixture(),digest('report'));
  let cohort = cohortFixture(scope);
  cohort.rows.shift();
  assert.throws(()=>checkDl31EvaluationCohort(scope,cohort),/dl31_cohort_played_maps_changed/);
  cohort = cohortFixture(scope);
  cohort.rows[0].pairedEligible=true;
  assert.throws(()=>checkDl31EvaluationCohort(scope,cohort),/dl31_excluded_series_present_in_paired_cohort/);
  cohort = cohortFixture(scope);
  cohort.rows[2].pairedEligible=false;
  assert.throws(()=>checkDl31EvaluationCohort(scope,cohort),/dl31_cohort_partial_series/);
  cohort = cohortFixture(scope);
  cohort.rows[2].seriesKey=key('900');
  assert.throws(()=>checkDl31EvaluationCohort(scope,cohort),/dl31_cohort_series_membership_changed/);
});
