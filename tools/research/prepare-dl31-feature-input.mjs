import assert from 'node:assert/strict';
import {V1_FEATURE_PROFILE} from '../../packages/contracts/dist/index.js';
import {conditionalDigest} from '../../.tools/s304-future-runtime/conditional-future-holdout.mjs';
import {expandConditionalInput,inspectConditionalSources} from './conditional-future-source-binding.mjs';

const us = time=>String(BigInt(Date.parse(time))*1000n);

// The full played-map denominator stays in the slot report, including unprepared series.
export function buildDl31FeatureInput(scope,archive,basis,frozenExposure) {
  const inspected = inspectConditionalSources(archive);
  const byId = new Map(inspected.rows.map(row=>[row.matchId,row]));
  const prepared = new Set(archive.targetMapIds);
  const mapIds = new Set([...frozenExposure.mapIds,...scope.requiredExposure.mapIds]);
  const seriesKeys = new Set([...frozenExposure.seriesKeys,...scope.requiredExposure.seriesKeys]);
  const series = [];
  let inventoryComplete = true;
  for (const slot of scope.series) {
    const members = slot.mapIds.filter(id=>prepared.has(id));
    const finishes = slot.mapIds.map(id=>byId.get(id)?.label?.completedAtUs);
    const completedAtUs = finishes.length && finishes.every(Boolean)
      ? String(finishes.reduce((latest,time)=>BigInt(time)>latest?BigInt(time):latest,0n)) : null;
    if (!members.length) {
      if (!slot.mapIds.length) continue;
      const observed = new Set(slot.mapIds.map(id=>byId.get(id)?.target?.seriesKey));
      const key = slot.seriesKey ?? (observed.size===1 ? [...observed][0] : null);
      if (!key || series.some(s=>s.seriesKey===key)) { inventoryComplete=false; continue; }
      series.push({seriesKey:key,eventId:scope.leagueId,mapIds:slot.mapIds,complete:true,
        completedAtUs,sourceSha256:scope.reportSha256});
      continue;
    }
    assert(members.length===slot.mapIds.length && !slot.excludedWholeSeries,'dl31_features_partial_or_excluded_series');
    const rows = members.map(id=>byId.get(id));
    const key = rows[0]?.target?.seriesKey;
    assert(key && (!slot.seriesKey || slot.seriesKey===key) && rows.every(r=>r?.target?.seriesKey===key &&
      r.target.eventId===scope.leagueId && r.label),'dl31_features_unbound_series');
    assert(!seriesKeys.has(key) && members.every(id=>!mapIds.has(id)),'dl31_features_exposure_conflict');
    series.push({seriesKey:key,eventId:scope.leagueId,mapIds:members,complete:true,
      completedAtUs,sourceSha256:scope.reportSha256});
  }
  assert.deepEqual(series.flatMap(s=>s.mapIds.filter(id=>prepared.has(id))).sort(),[...prepared].sort(),'dl31_features_foreign_target');
  const scopeIds = new Set(scope.playedMapIds);
  const historyRows = archive.historyMapIds.map(id=>{
    const row = byId.get(id);
    assert(!scopeIds.has(id) && row?.history && row.heroHistory,'dl31_features_invalid_history');
    return row;
  });
  const fingerprint = conditionalDigest(inspected.archive), snapshotAtUs = us(archive.recordedAt);
  const {syntheticOnly} = archive;
  const compact = {format:'conditional-shared-history-input-v1',syntheticOnly,
    window:{fromAtUs:us(scope.window.fromAt),untilAtUs:us(scope.window.until)},eventIds:[scope.leagueId],
    inventoryComplete,inventorySourceSha256:scope.reportSha256,
    exposure:{sourceSha256:frozenExposure.sourceSha256,mapIds:[...mapIds].sort(),seriesKeys:[...seriesKeys].sort()},
    series,targets:archive.targetMapIds.map(id=>byId.get(id).target),
    history:{schemaVersion:1,profile:V1_FEATURE_PROFILE,sourceFingerprint:fingerprint,
      identityRevision:basis.identityRevision,warmupFromAtUs:basis.warmupFromAtUs,snapshotAtUs,syntheticOnly,
      identities:archive.identities,maps:historyRows.map(row=>row.history)},
    heroHistory:{format:'verified-player-hero-history-v1',sourceSha256:fingerprint,syntheticOnly,snapshotAtUs,
      fromAtUs:basis.warmupFromAtUs,toAtUs:snapshotAtUs,maps:historyRows.map(row=>row.heroHistory)}};
  expandConditionalInput(compact);
  return compact;
}
