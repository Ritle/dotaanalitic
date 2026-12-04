import assert from 'node:assert/strict';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {valveMembershipSource} from './series-membership-core.mjs';
import {parseBindingEvidenceJson as parse} from './conditional-tournament-binding-v2.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {sharedExposure} from './shared-exposure.mjs';
import {readDl31FirstArchive} from './verify-dl31-first-archive.mjs';

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Time = z.iso.datetime({precision:3});
export const Dl31ValveArchive = z.object({
  format:z.literal('dl31-valve-series-archive-v1'),registrationSha256:Hash,
  url:z.string(),fetchedAt:Time,status:z.literal(200),sha256:Hash
}).strict();
const decode = bytes => parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
export const dl31ValveSeriesUrl = leagueId =>
  'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+leagueId+'&delay_seconds=0';

function isCompleteSeries(row) {
  if (row.bestOf === 2) return row.mapIds.length === 2;
  if (![1,3,5].includes(row.bestOf) || row.mapIds.length > row.bestOf) return false;
  const winsRequired = Math.floor(row.bestOf/2)+1;
  const winnerIndex = row.score.findIndex(score=>score===winsRequired);
  return winnerIndex !== -1 && row.matches.at(-1)?.winner === row.teams[winnerIndex];
}

function indexMembership(rows,keyFor) {
  const entries = new Map();
  for (const row of rows) {
    for (const key of keyFor(row)) {
      const current = entries.get(key) ?? new Set();
      current.add(row.nodeId);
      entries.set(key,current);
    }
  }
  return entries;
}

export function reconcileDl31FirstCandidates(discovery,valveManifest,bytes,shared) {
  const valve = Dl31ValveArchive.parse(valveManifest);
  assert.equal(valve.registrationSha256,discovery.registrationSha256,'dl31_valve_receipt_mismatch');
  assert.equal(valve.url,dl31ValveSeriesUrl(discovery.leagueId),'dl31_valve_league_mismatch');
  assert(Time.parse(shared.observedAt) >= valve.fetchedAt && valve.fetchedAt >= discovery.observedAt,
    'dl31_reconciliation_clock_mismatch');
  assert(Array.isArray(shared.revisions) && shared.revisions.length>0,'dl31_shared_revisions_required');
  shared.revisions.forEach(value=>Hash.parse(value));
  assert.equal(sha(bytes),valve.sha256,'dl31_valve_body_sha_mismatch');
  const raw = decode(bytes);
  const file = valve.sha256 + '.json';
  const {rows} = valveMembershipSource(bytes,{...valve,file},file);
  const played = rows.filter(row=>row.mapIds.length);
  const maps = new Map(discovery.maps.map(map=>[map.matchId,map]));
  const nodesByMap = indexMembership(played,row=>row.mapIds);
  const nodesByValveId = indexMembership(rows,row=>row.providerSeriesId ? [row.providerSeriesId] : []);
  const openDotaIds = row => [...new Set(row.mapIds.map(matchId=>maps.get(matchId)?.seriesId).filter(Boolean))];
  const nodesByOpenDotaId = indexMembership(played,openDotaIds);
  // Valve can report a series-info row without a bracket node. Such a row can still conflict with membership.
  const infoByMap = indexMembership(raw.series_infos.map(info=>({
    nodeId:String(info.series_id),mapIds:info.match_ids.map(String)
  })),row=>row.mapIds);
  const excludedMaps = new Set(shared.inventory.mapIds);
  const excludedSeries = new Set(shared.inventory.openDotaSeriesIds);
  const series = played.map(row=>{
    const observed = row.mapIds.map(matchId=>maps.get(matchId)).filter(Boolean);
    const discoveredSeries = openDotaIds(row);
    const excludedMapIds = row.mapIds.filter(matchId=>excludedMaps.has(matchId));
    const excludedOpenDotaSeriesIds = discoveredSeries.filter(seriesId=>excludedSeries.has(seriesId));
    const reasons = [...row.reasons];
    if (!isCompleteSeries(row)) reasons.push('SERIES_FORMAT_OR_COMPLETION_UNVERIFIED');
    if (row.mapIds.some(matchId=>nodesByMap.get(matchId)?.size !== 1 || infoByMap.get(matchId)?.size !== 1) ||
      nodesByValveId.get(row.providerSeriesId)?.size !== 1) reasons.push('VALVE_MEMBERSHIP_AMBIGUOUS');
    if (discoveredSeries.length > 1 || discoveredSeries.some(seriesId=>nodesByOpenDotaId.get(seriesId)?.size !== 1)) {
      reasons.push('OPENDOTA_SERIES_CONFLICT');
    }
    if (observed.some(map=>map.status !== 'candidate')) reasons.push('DISCOVERY_MAP_SCOPE_REVIEW_REQUIRED');
    if (excludedMapIds.length) reasons.push('MAP_ALREADY_EXPOSED');
    if (excludedOpenDotaSeriesIds.length) reasons.push('OPENDOTA_SERIES_ALREADY_EXPOSED');
    const status = excludedMapIds.length || excludedOpenDotaSeriesIds.length ? 'excluded_whole_series'
      : reasons.length ? 'series_review_required' : 'native_membership_confirmed';
    return {valveNodeId:row.nodeId,valveSeriesId:row.providerSeriesId,bestOf:row.bestOf,mapIds:row.mapIds,
      firstArchiveMapIds:observed.map(map=>map.matchId),openDotaSeriesIds:discoveredSeries,status,
      reasons,excludedMapIds,excludedOpenDotaSeriesIds};
  });
  return {format:'dl31-first-series-reconciliation-v1',registrationSha256:discovery.registrationSha256,
    leagueId:discovery.leagueId,firstArchiveSha256:discovery.archiveSha256,valveBodySha256:valve.sha256,valveObservedAt:valve.fetchedAt,
    exposure:{observedAt:shared.observedAt,revisions:shared.revisions,inventorySha256:sha(JSON.stringify(shared.inventory))},
    series,unmatchedFirstArchiveMapIds:discovery.maps.filter(map=>!nodesByMap.has(map.matchId)).map(map=>map.matchId),
    pandaScoreSlotBindingsVerified:false,evaluationAllowed:false};
}

export async function readDl31FirstReconciliation(directory,archiveSha,valvePath,valveManifestSha,shared) {
  Hash.parse(valveManifestSha);
  const discovery = await readDl31FirstArchive(directory,archiveSha);
  const {bytes:manifest} = await bounded(valvePath,16384,valveManifestSha);
  const valve = Dl31ValveArchive.parse(decode(manifest));
  const {bytes:body} = await bounded(join(dirname(valvePath),valve.sha256+'.json'),16777216,valve.sha256);
  return {...reconcileDl31FirstCandidates(discovery,valve,body,shared),valveManifestSha256:valveManifestSha};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [directory,archiveSha,valvePath,valveManifestSha,...extra] = process.argv.slice(2);
    assert(directory && archiveSha && valvePath && valveManifestSha && !extra.length,'dl31_reconciliation_arguments_required');
    const shared = await sharedExposure(process.env.RESEARCH_DATABASE_URL);
    console.log(JSON.stringify(await readDl31FirstReconciliation(directory,archiveSha,valvePath,valveManifestSha,shared),null,2));
  } catch (error) {
    const code = error?.message;
    console.error(JSON.stringify({status:'reconciliation_blocked',reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)
      ? code : 'invalid_reconciliation_evidence'}));
    process.exitCode = 1;
  }
}
