import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {id,sha} from './exposure-ledger-core.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Id = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value=>BigInt(value)<=9223372036854775807n);
const Slot = z.object({
  slot:z.string().min(1),pandaScoreMeetingId:Id,bestOf:z.union([z.literal(1),z.literal(2),z.literal(3),z.literal(5)]),
  mapIds:z.array(Id).max(5),valveNodeId:Id.nullable(),openDotaSeriesId:Id.nullable(),
  pandaMapTimes:z.array(z.object({mapId:Id,startedAt:z.iso.datetime({precision:3}),
    completedAt:z.iso.datetime({precision:3})}).strict()).max(5).optional(),
  membershipConfirmed:z.boolean(),technicalNoMaps:z.boolean(),
  status:z.enum(['excluded_whole_series','slot_review_required','technical_no_maps','bound_native_series']),
  reasons:z.array(z.string())
});
const Report = z.object({
  format:z.literal('dl31-final-slot-reconciliation-v1'),receiptSha256:Hash,leagueId:Id,
  denominatorVerified:z.boolean(),playedMapCount:z.number().int().nonnegative().nullable(),
  missingStages:z.array(Id),unregisteredPandaScoreMeetings:z.array(Id),unboundValveNodes:z.array(Id),
  unmatchedFirstArchiveMapIds:z.array(Id),slots:z.array(Slot).min(1).max(500),
  firstArchiveSha256:Hash,valveManifestSha256:Hash,scheduleSha256:Hash,finalManifestSha256:Hash,
  exposure:z.object({registeredSha256:Hash,shared:z.object({inventorySha256:Hash,revisions:z.array(Hash).min(1),
    observedAt:z.iso.datetime({precision:3}).optional()})}),
  evaluationAllowed:z.literal(false)
});
const ordered = values=>[...values].sort((a,b)=>BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0);
const unique = (values,reason)=>assert.equal(new Set(values).size,values.length,reason);
const seriesKey = value=>JSON.stringify(['opendota',id(value)]);

export function prepareDl31EvaluationScope(raw,reportSha256) {
  const report = Report.parse(raw);
  Hash.parse(reportSha256);
  assert(report.denominatorVerified && report.playedMapCount!==null && !report.missingStages.length &&
    !report.unregisteredPandaScoreMeetings.length && !report.unboundValveNodes.length &&
    !report.unmatchedFirstArchiveMapIds.length,'dl31_played_map_denominator_unverified');
  unique(report.slots.map(slot=>slot.slot),'dl31_duplicate_slot');
  unique(report.slots.map(slot=>slot.pandaScoreMeetingId),'dl31_duplicate_meeting');
  const series = report.slots.map(slot=>{
    const excluded = slot.status==='excluded_whole_series';
    const technical = slot.technicalNoMaps;
    const allowedState = technical ? ['technical_no_maps','excluded_whole_series'] : ['bound_native_series','excluded_whole_series'];
    assert(!slot.reasons.length && allowedState.includes(slot.status),'dl31_scope_contains_unconfirmed_slot');
    if (technical) assert(!slot.mapIds.length && slot.valveNodeId===null && slot.openDotaSeriesId===null,
      'dl31_technical_slot_contains_maps');
    else {
      const minimum = slot.bestOf===2 ? 2 : Math.floor(slot.bestOf/2)+1;
      assert(slot.membershipConfirmed && slot.valveNodeId && slot.mapIds.length>=minimum &&
        slot.mapIds.length<=slot.bestOf,'dl31_scope_contains_unconfirmed_series');
    }
    if (slot.pandaMapTimes) {
      assert.deepEqual(slot.pandaMapTimes.map(row=>row.mapId),slot.mapIds,'dl31_panda_clock_map_mismatch');
      assert(slot.pandaMapTimes.every((row,index)=>row.startedAt>=proposal.window.fromInclusive &&
        row.startedAt<row.completedAt && row.completedAt<proposal.window.untilExclusive &&
        (!index || slot.pandaMapTimes[index-1].completedAt<=row.startedAt)), 'dl31_panda_clock_order_invalid');
    }
    return {slot:slot.slot,pandaScoreMeetingId:slot.pandaScoreMeetingId,valveNodeId:slot.valveNodeId,
      ...(slot.pandaMapTimes && {pandaMapTimes:slot.pandaMapTimes}),
      seriesKey:slot.openDotaSeriesId===null?null:seriesKey(slot.openDotaSeriesId),
      mapIds:slot.mapIds,excludedWholeSeries:excluded,technicalNoMaps:technical};
  });
  unique(series.map(row=>row.valveNodeId).filter(Boolean),'dl31_duplicate_valve_node');
  unique(series.map(row=>row.seriesKey).filter(Boolean),'dl31_duplicate_opendota_series');
  const playedMapIds = ordered(series.flatMap(row=>row.mapIds));
  unique(playedMapIds,'dl31_duplicate_played_map');
  assert.equal(playedMapIds.length,report.playedMapCount,'dl31_played_map_count_mismatch');
  const excludedMapIds = ordered(series.filter(row=>row.excludedWholeSeries).flatMap(row=>row.mapIds));
  const excludedSeriesKeys = series.filter(row=>row.excludedWholeSeries&&row.seriesKey).map(row=>row.seriesKey).sort();
  return {format:'dl31-evaluation-scope-v1',receiptSha256:report.receiptSha256,reportSha256,leagueId:report.leagueId,
    window:{fromAt:proposal.window.fromInclusive,until:proposal.window.untilExclusive},
    sourceSha256:{firstArchive:report.firstArchiveSha256,valveManifest:report.valveManifestSha256,
      schedule:report.scheduleSha256,finalManifest:report.finalManifestSha256},
    exposure:report.exposure,playedMapCount:report.playedMapCount,playedMapIds,
    candidatesForFeaturePreparation:ordered(series.filter(row=>!row.excludedWholeSeries).flatMap(row=>row.mapIds)),
    requiredExposure:{sourceSha256:reportSha256,mapIds:excludedMapIds,seriesKeys:excludedSeriesKeys},
    series,evaluationAllowed:false};
}

const Cohort = z.object({
  format:z.literal('conditional-evaluation-cohort-v1'),syntheticOnly:z.boolean(),
  window:z.object({fromAt:z.string(),until:z.string()}),scope:z.array(z.object({leagueId:Id})),
  denominatorComplete:z.boolean(),counts:z.object({
    knownPossibleMaps:z.number().int().nonnegative(),verifiedProDenominator:z.number().int().nonnegative(),
    pairedMaps:z.number().int().nonnegative(),pairedSeries:z.number().int().nonnegative()
  }),
  pairedCoverage:z.number().min(0).max(1).nullable(),pairedMapIds:z.array(Id).max(5000),
  rows:z.array(z.object({
    matchId:Id,seriesKey:z.string().nullable(),eventId:Id.nullable(),inDenominator:z.boolean(),pairedEligible:z.boolean()
  })).max(5000),evaluationAllowed:z.literal(false)
});

export function checkDl31EvaluationCohort(scope,raw) {
  const cohort = Cohort.parse(raw);
  assert(cohort.window.fromAt===scope.window.fromAt && cohort.window.until===scope.window.until &&
    cohort.scope.length===1 && cohort.scope[0].leagueId===scope.leagueId,'dl31_cohort_scope_mismatch');
  assert(cohort.denominatorComplete,'dl31_cohort_denominator_incomplete');
  assert.deepEqual(ordered(cohort.rows.map(row=>row.matchId)),scope.playedMapIds,'dl31_cohort_played_maps_changed');
  assert(cohort.rows.every(row=>row.inDenominator && row.eventId===scope.leagueId),'dl31_cohort_denominator_rows_changed');
  assert(cohort.counts.knownPossibleMaps===scope.playedMapCount &&
    cohort.counts.verifiedProDenominator===scope.playedMapCount,'dl31_cohort_denominator_count_changed');
  const byId = new Map(cohort.rows.map(row=>[row.matchId,row]));
  const seriesKeys = new Set();
  let pairedSeries = 0;
  for (const series of scope.series.filter(row=>row.mapIds.length)) {
    const rows = series.mapIds.map(matchId=>byId.get(matchId));
    const keys = new Set(rows.map(row=>row.seriesKey));
    assert(keys.size===1 && !keys.has(null) && (!series.seriesKey||keys.has(series.seriesKey)),'dl31_cohort_series_membership_changed');
    const [key] = keys;
    const [provider,providerId] = JSON.parse(key);
    assert(provider==='opendota' && seriesKey(providerId)===key && !seriesKeys.has(key),'dl31_cohort_series_key_conflict');
    seriesKeys.add(key);
    const paired = rows.filter(row=>row.pairedEligible).length;
    assert(!series.excludedWholeSeries || paired===0,'dl31_excluded_series_present_in_paired_cohort');
    assert(paired===0 || paired===rows.length,'dl31_cohort_partial_series');
    if (paired) pairedSeries++;
  }
  const pairedMapIds = ordered(cohort.rows.filter(row=>row.pairedEligible).map(row=>row.matchId));
  assert.deepEqual(ordered(cohort.pairedMapIds),pairedMapIds,'dl31_paired_map_list_changed');
  assert(cohort.counts.pairedMaps===pairedMapIds.length && cohort.counts.pairedSeries===pairedSeries,'dl31_paired_counts_changed');
  const pairedCoverage = scope.playedMapCount ? pairedMapIds.length/scope.playedMapCount : null;
  assert.equal(cohort.pairedCoverage,pairedCoverage,'dl31_paired_coverage_changed');
  return {status:'cohort_scope_verified',receiptSha256:scope.receiptSha256,reportSha256:scope.reportSha256,
    playedMapCount:scope.playedMapCount,pairedMaps:pairedMapIds.length,pairedSeries,pairedCoverage,
    syntheticOnly:cohort.syntheticOnly,evaluationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const [mode,reportPath,reportSha256,cohortPath,cohortSha256,...extra] = process.argv.slice(2);
    assert(reportPath && !extra.length && ((mode==='prepare' && !cohortPath) ||
      (mode==='check-cohort' && cohortPath && cohortSha256)),'dl31_evaluation_scope_arguments_required');
    Hash.parse(reportSha256);
    const {data:report} = await bounded(reportPath,8388608,reportSha256);
    const scope = prepareDl31EvaluationScope(report,reportSha256);
    if (mode==='prepare') console.log(JSON.stringify(scope,null,2));
    else {
      Hash.parse(cohortSha256);
      const {data:cohort} = await bounded(cohortPath,16777216,cohortSha256);
      console.log(JSON.stringify({...checkDl31EvaluationCohort(scope,cohort),cohortSha256},null,2));
    }
  } catch (error) {
    const code = error?.message;
    console.error(JSON.stringify({status:'evaluation_scope_blocked',reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)
      ? code : 'invalid_evaluation_scope'}));
    process.exitCode = 1;
  }
}
