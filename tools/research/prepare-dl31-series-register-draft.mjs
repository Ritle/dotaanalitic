import assert from 'node:assert/strict';
import {realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {MatchSchema} from '../../packages/ingestion/dist/opendota/schemas.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {readDl31DetailScope,verifyDl31MapDetails} from './capture-dl31-map-details.mjs';
import {parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {sha} from './exposure-ledger-core.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};

const clockFields=MatchSchema.pick({match_id:true,series_id:true,start_time:true,duration:true});
const utc=seconds=>new Date(seconds*1000).toISOString();
const delta=(a,b)=>Date.parse(a)-Date.parse(b);

// Both inputs have passed their archive checks. Retain every scheduled slot for owner review.
export function draftDl31SeriesRegister(scope,details,manifestSha256,syntheticOnly) {
  const claims=new Map();
  const slots=scope.series.map(slot=>{
    const reasons=new Set();
    const maps=slot.mapIds.map((mapId,index)=>{
      const detail=details.get(mapId);
      assert(detail,'dl31_register_detail_missing');
      const panda=slot.pandaMapTimes?.[index];
      const startDifferenceMs=panda?delta(detail.startedAt,panda.startedAt):null;
      const completionDifferenceMs=panda?delta(detail.completedAt,panda.completedAt):null;
      if (!panda) reasons.add('PANDASCORE_TIMES_UNAVAILABLE');
      else if (startDifferenceMs || completionDifferenceMs) reasons.add('PROVIDER_TIMES_DIFFER');
      return {mapId,...detail,pandaStartedAt:panda?.startedAt??null,pandaCompletedAt:panda?.completedAt??null,
        startDifferenceMs,completionDifferenceMs};
    });
    const slotSeriesId=slot.seriesKey?JSON.parse(slot.seriesKey)[1]:null;
    const ids=new Set(maps.map(m=>m.detailSeriesId).filter(Boolean));
    if (slotSeriesId) ids.add(slotSeriesId);
    for (const id of ids) claims.set(id,(claims.get(id)??0)+1);
    if (maps.some(m=>!m.detailSeriesId)) reasons.add('DETAIL_SERIES_ID_MISSING');
    if (ids.size>1) reasons.add('SERIES_ID_CONFLICT');
    const orderConflict=maps.some((map,i)=>i>0 && map.startedAt<maps[i-1].completedAt);
    if (orderConflict) reasons.add('DETAIL_MAP_ORDER_CONFLICT');
    if (maps.some(map=>map.completedAt>=scope.window.until)) reasons.add('MAP_COMPLETION_OUTSIDE_WINDOW');
    const nativeSeriesId=ids.size===1 && maps.every(m=>m.detailSeriesId)?[...ids][0]:null;
    return {slot:slot.slot,pandaScoreMeetingId:slot.pandaScoreMeetingId,valveNodeId:slot.valveNodeId,
      technicalNoMaps:slot.technicalNoMaps,excludedWholeSeries:slot.excludedWholeSeries,
      slotSeriesId,nativeSeriesId,mapIds:slot.mapIds,completedAt:orderConflict?null:maps.at(-1)?.completedAt??null,
      maps,reasons:[...reasons]};
  });
  for (const slot of slots) {
    if ([slot.slotSeriesId,...slot.maps.map(m=>m.detailSeriesId)].some(id=>claims.get(id)>1)) {
      slot.nativeSeriesId=null;
      slot.reasons.push('SERIES_ID_USED_IN_MULTIPLE_SLOTS');
    }
  }
  return {format:'dl31-native-event-register-draft-v1',status:'awaiting_owner_review',reviewedAt:null,evaluationAllowed:false,
    editionKey:proposal.scope.edition,stage:'main_event',
    leagueId:scope.leagueId,syntheticOnly,registrationSha256:scope.receiptSha256,reportSha256:scope.reportSha256,
    detailManifestSha256:manifestSha256,pandaManifestSha256:scope.sourceSha256.finalManifest,
    valveManifestSha256:scope.sourceSha256.valveManifest,playedMapCount:scope.playedMapCount,slots};
}

export const registerDraftBytes=draft=>Buffer.from(JSON.stringify(draft,null,2)+'\n');

// Both callers verify the detail manifest and its complete receipt set before reading it here.
export async function replayDl31RegisterDraft(scope,detailDir,detailSha,syntheticOnly) {
  const {data:manifest}=await bounded(join(detailDir,'manifest.json'),1048576,detailSha);
  const details=new Map();
  let latestObservation=[scope.window.until,scope.exposure.shared.observedAt??scope.window.until].sort().at(-1);
  for (const reference of manifest.receipts) {
    const {data}=await bounded(join(detailDir,reference.file),17*1024*1024,reference.sha256);
    if (data.observedAt>latestObservation) latestObservation=data.observedAt;
    const m=clockFields.parse(parseBindingEvidenceJson(data.rawBody));
    details.set(m.match_id,{detailSeriesId:m.series_id??null,startedAt:utc(m.start_time),completedAt:utc(m.start_time+m.duration),
      openDotaFetchedAt:data.source.fetchedAt,detailReceiptSha256:reference.sha256});
  }
  return {draft:draftDl31SeriesRegister(scope,details,detailSha,syntheticOnly),latestObservation};
}

async function main() {
  const [report,reportSha,directory,detailSha,flag,...extra]=process.argv.slice(2);
  assert(report && directory && detailSha && !extra.length && (!flag || flag==='--synthetic'),'dl31_register_arguments_required');
  const detailDir=await realpath(resolve(directory));
  const privateRoot=await realpath(resolve(import.meta.dirname,'../../.tools'));
  const rel=relative(privateRoot,detailDir);
  assert(rel && !rel.startsWith('..') && !isAbsolute(rel),'dl31_private_detail_directory_required');
  const scope=await readDl31DetailScope(resolve(report),reportSha);
  await verifyDl31MapDetails(scope,detailDir,detailSha);
  const {draft}=await replayDl31RegisterDraft(scope,detailDir,detailSha,flag==='--synthetic');
  const bytes=registerDraftBytes(draft),sha256=sha(bytes);
  const path=join(dirname(detailDir),'dl31-series-register-draft-'+sha256+'.json');
  await publishArchiveBytes(path,bytes);
  return {status:draft.status,path,sha256,syntheticOnly:draft.syntheticOnly,playedMaps:draft.playedMapCount,
    technicalSlots:draft.slots.filter(s=>s.technicalNoMaps).length,slotsWithIssues:draft.slots.filter(s=>s.reasons.length).length};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  main().then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{
    console.error(JSON.stringify({status:'register_draft_blocked',reason:/^[a-z0-9_]+$/.test(error.message)?error.message:'invalid_register_sources',
      ...(error.missingMapIds && {missingMapIds:error.missingMapIds}),...(error.mapId && {mapId:error.mapId})}));
    process.exitCode=1;
  });
}
