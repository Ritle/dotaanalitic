import assert from 'node:assert/strict';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {EvaluationDiscoveryEntrySchema,EvaluationDiscoveryRowsSchema} from '../../packages/contracts/dist/index.js';
import {leagueRosterOriginal} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {compileDl31SourceRuntime} from './build-dl31-source-archive.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {indexValveGraph} from './dl30-valve-results.mjs';
import {id,sha} from './exposure-ledger-core.mjs';
import {reservedInventory} from './dl30-playoff-exposure.mjs';
import {enrolledSeries,reviewEnrollment,verifyDl30ReviewTime} from './prepare-dl30-h2-enrollment.mjs';
import binding from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};

const until = new Date(policy.captureEndsBefore).toISOString();
const league = binding.league;
const editionKey = 'dreamleague-30-playoffs-h2-supplement';
const key = seriesId=>JSON.stringify(['opendota',seriesId]);

export function inspectFinalLeaguePage(rawPage,latestAllowedMs) {
  const page = EvaluationDiscoveryEntrySchema.parse(rawPage);
  assert(page.status==='captured' && page.endpoint==='/leagues/'+league+'/matches' &&
    sha(page.rawBody)===page.payloadSha256,'invalid_league_page');
  const at=Date.parse(page.fetchedAt);
  assert(page.fetchedAt>=until && at<=latestAllowedMs,'invalid_final_page_clock');
  const played = EvaluationDiscoveryRowsSchema.parse(JSON.parse(page.rawBody));
  assert(played.every(r=>(r.leagueid===null || r.leagueid===league) &&
    (r.start_time===null || r.start_time*1000<=at)),'foreign_or_future_league_row');
  const byId = new Map(played.map(row=>[row.match_id,row]));
  assert.equal(byId.size,played.length,'duplicate_league_map');
  return {page,played,byId};
}

export async function buildFromPages(membership,archive,graph,bytes,rawPage,source) {
  const groups = enrolledSeries(membership);
  const inventory = reservedInventory(source,membership.reservationSha256,membership.registeredAt,
    groups.map(({slot,seriesId,maps})=>({slot,seriesId,mapIds:maps.map(m=>m.matchId)})));
  if (!archive.syntheticOnly) verifyDl30ReviewTime(membership,archive.recordedAt);
  const latestAllowedMs=archive.syntheticOnly?Infinity:Date.now();
  const {page,played,byId}=inspectFinalLeaguePage(rawPage,latestAllowedMs);
  assert(graph.kind==='graph' && !graph.error && graph.httpStatus===200 && graph.url===leagueRosterOriginal(league),
    'invalid_valve_receipt');
  assert(new Date(graph.fetchedAt).toISOString()===graph.fetchedAt && graph.fetchedAt>=until &&
    Date.parse(graph.fetchedAt)<=latestAllowedMs,'invalid_final_page_clock');
  const receipts = new Map(archive.receipts.map(row=>[row.matchId,row]));
  const {nodes} = indexValveGraph(bytes,graph);
  const valveClaims = new Map();
  for (const info of JSON.parse(bytes).series_infos) {
    for (const matchId of info.match_ids.map(String)) valveClaims.set(matchId,(valveClaims.get(matchId)??0)+1);
  }
  const exposure = {mapIds:inventory.mapIds.map(id),seriesKeys:inventory.openDotaSeriesIds.map(s=>key(id(s)))};
  const exposedMeetings = new Set(inventory.pandaScoreMeetingIds.map(id));
  const pendingSlots = membership.rows.filter(r=>r.status==='awaiting_verified_maps').map(r=>r.slot);
  const series = [];
  for (const group of membership.rows.filter(r=>r.seriesId)) {
    const mapIds = group.maps.map(map=>map.matchId);
    // Valve and OpenDota have separate series namespaces. The Dota map IDs bind the sources.
    const candidates = nodes.filter(node=>node.matches.some(m=>m.id===mapIds[0]));
    assert(candidates.length===1 && candidates[0].complete,'valve_series_missing_or_ambiguous');
    const node = candidates[0];
    assert.deepEqual(node.matches.map(m=>m.id),mapIds,'valve_series_map_order_mismatch');
    assert(node.matches.filter(m=>m.winner===node.matches.at(-1).winner).length===2 &&
      (node.matches.length===2 || node.matches[0].winner!==node.matches[1].winner),'invalid_bo3_result');
    assert(played.every(m=>m.series_id!==group.seriesId || mapIds.includes(m.match_id)),'league_series_members_mismatch');
    let end = 0;
    for (const match of node.matches) {
      const m = byId.get(match.id);
      assert(m && valveClaims.get(match.id)===1 && (m.series_id===null || m.series_id===group.seriesId) &&
        (!m.radiant_team_id || m.radiant_team_id!==m.dire_team_id) &&
        [m.radiant_team_id,m.dire_team_id].every(t=>t===null || node.teams.includes(t)),
        'unverified_map_or_teams');
      const receipt = receipts.get(match.id);
      const detail = receipt && JSON.parse(receipt.rawBody);
      const start = m.start_time ?? detail?.start_time;
      if (detail) {
        const teams = [detail.radiant_team_id,detail.dire_team_id].map(String);
        assert(detail.start_time===start && detail.duration===match.duration && typeof detail.radiant_win==='boolean' &&
          teams[0]!==teams[1] && teams.every(t=>node.teams.includes(t)) &&
          teams[detail.radiant_win?0:1]===match.winner,'archive_valve_map_mismatch');
      }
      assert(Number.isSafeInteger(start) && start>0 && start>=end && Number.isSafeInteger(match.duration) &&
        match.duration>0,'invalid_map_intervals');
      end = start+match.duration;
    }
    const completedAt = new Date(end*1000).toISOString();
    assert(completedAt<=graph.fetchedAt && completedAt<=page.fetchedAt,'completion_after_source');
    if (group.status==='enrolled_for_h2') {
      assert(!exposedMeetings.has(group.slot) && !exposure.seriesKeys.includes(key(group.seriesId)) &&
        !mapIds.some(m=>exposure.mapIds.includes(m)),'enrolled_series_exposure_changed');
    } else if (group.status==='excluded_whole_series' && !exposure.seriesKeys.includes(key(group.seriesId))) {
      exposure.seriesKeys.push(key(group.seriesId));
    }
    series.push({nativeSeriesId:group.seriesId,state:'finished',mapIds,completedAt});
  }
  const rawBody = JSON.stringify({format:'reviewed-native-event-register-v1',editionKey,leagueId:league,stage:'main_event',
    closed:pendingSlots.length===0,series});
  const reviewedAt = [graph.fetchedAt,page.fetchedAt].sort().at(-1);
  const {input,review} = await reviewEnrollment(membership,archive,{format:'conditional-enrollment-input-v1',syntheticOnly:archive.syntheticOnly,
    snapshotAt:[reviewedAt,archive.recordedAt].sort().at(-1),window:{fromAt:new Date(membership.registeredAt).toISOString(),until},
    scope:[{editionKey,leagueId:league}],pages:[{...page,sequence:0}],registers:[{rawBody,bodySha256:sha(rawBody),reviewedAt,
      evidenceRef:'valve:'+graph.bodySha256+'/opendota:'+page.payloadSha256}],exposure});
  const seriesById = new Map(review.series.map(item=>[item.nativeSeriesId,item]));
  const mapsById = new Map(review.rows.map(row=>[row.matchId,row]));
  const slots = membership.rows.map(row=>({
    slot:row.slot,membershipStatus:row.status,seriesId:row.seriesId??null,
    seriesReasons:seriesById.get(row.seriesId)?.reasons??[],
    maps:(row.maps??[]).map(({matchId})=>{
      const {eligible,reasons} = mapsById.get(matchId);
      return {matchId,eligible,reasons};
    })
  }));
  return {input,pendingSlots,slots,status:review.status,denominatorComplete:review.denominatorComplete,
    knownPossibleMaps:review.knownPossibleMaps,verifiedProDenominator:review.verifiedProDenominator,
    reasons:review.reasons,eligibleMaps:review.eligibleMaps};
}

export async function buildFiles(args) {
  assert(args.length===11,'expected_five_path_sha_pairs_and_output');
  const [membershipPath,membershipSha,archivePath,archiveSha,graphPath,graphSha,pagePath,pageSha,inventoryPath,inventorySha,output] = args;
  const sources = {membershipSha,archiveSha,graphSha,pageSha,inventorySha};
  assert(Object.values(sources).every(s=>/^[a-f0-9]{64}$/.test(s)),'pinned_hash_required');
  const [membership,archive] = await Promise.all([bounded(membershipPath,1048576,membershipSha),bounded(archivePath,32*1048576,archiveSha)]);
  if (!archive.data.syntheticOnly) verifyDl30ReviewTime(membership.data,archive.data.recordedAt);
  const [graph,page,inventory] = await Promise.all([bounded(graphPath,65536,graphSha),bounded(pagePath,16*1048576,pageSha),
    bounded(inventoryPath,32*1048576,inventorySha)]);
  assert(/^[a-f0-9]{64}$/.test(graph.data.bodySha256),'invalid_graph_body_hash');
  const body = await bounded(join(dirname(graphPath),graph.data.bodySha256+'.body'),32*1048576,graph.data.bodySha256);
  const {input,...review} = await buildFromPages(membership.data,archive.data,graph.data,body.bytes,page.data,inventory.data);
  const bytes = Buffer.from(JSON.stringify(input)+'\n');
  assert(bytes.length<=32*1048576,'enrollment_file_too_large');
  await publishArchiveBytes(output,bytes);
  return {output,sha256:sha(bytes),sources,maps:input.preparedTargetIds.length,...review,
    syntheticOnly:input.syntheticOnly,supplementalOnly:true,scoringAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  compileDl31SourceRuntime();
  console.log(JSON.stringify(await buildFiles(process.argv.slice(2))));
}
