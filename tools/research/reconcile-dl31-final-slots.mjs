import assert from 'node:assert/strict';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {PandaResultMatchSchema} from '../../apps/api/dist/modules/scenarios/journal-result-contract.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {parseBindingEvidenceJson as parse} from './conditional-tournament-binding-v2.mjs';
import {id,sha} from './exposure-ledger-core.mjs';
import {readPandaFinalPages} from './review-dl30-swiss-played-maps.mjs';
import {readDl31FirstReconciliation} from './reconcile-dl31-first-candidates.mjs';
import {readVerifiedDl31Report} from './verify-dl31-report.mjs';
import {sharedExposure} from './shared-exposure.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};

const decode = bytes=>parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const hash = value=>assert(typeof value==='string' && /^[a-f0-9]{64}$/.test(value),'dl31_sha_required');
const sameOrder = (a,b)=>a.length===b.length && a.every((value,index)=>value===b[index]);
const exposureReasons = new Set(['MAP_ALREADY_EXPOSED','OPENDOTA_SERIES_ALREADY_EXPOSED']);
const window = proposal.window;
const seriesStartTime=z.iso.datetime({offset:true});

export async function readDl31Registration(db,receiptSha256) {
  const {rows:[row]} = await sql`SELECT p.evidence,p.inventory_text,r.observed_at
    FROM dl31_registration_receipts r JOIN dl31_registration_plans p USING (digest)
    JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
    WHERE r.singleton AND r.digest=${receiptSha256}`.execute(db);
  if (!row) return null;
  assert.equal(sha(row.evidence),receiptSha256,'dl31_registration_sha_mismatch');
  const evidence = parse(row.evidence);
  assert.equal(sha(row.inventory_text),evidence.exclusionUnionSha256,'dl31_registered_exclusions_sha_mismatch');
  return {receiptSha256,registeredAt:row.observed_at.toISOString(),evidence,inventory:parse(row.inventory_text)};
}

export function registeredDl31Slots(registration,report) {
  const evidence = registration.evidence;
  assert.equal(evidence.format,'dl31-owner-review-v2');
  const schedule = report.schedule;
  assert(['schedule_fixtures_match','schedule_fixtures_pending'].includes(schedule?.status),'dl31_registered_slots_required');
  assert(evidence.firstScheduledAt===schedule.firstScheduledAt && report.checkedAt===evidence.scheduleCheckedAt &&
    report.sources.editions.ids[0]===evidence.pandaScoreEditionId && report.sources.opendota.ids[0]===evidence.openDotaLeagueId &&
    report.checkedAt<=registration.registeredAt && registration.registeredAt<schedule.firstScheduledAt,
  'dl31_registered_schedule_mismatch');
  const official = new Map(schedule.fixtureComparison.slots.map(slot=>[slot.slot,slot]));
  const scheduled = new Map(schedule.series.map(row=>[row.matchId,row]));
  const result = evidence.slots.map(slot=>{
    const fixture = official.get(slot.slot), meeting = scheduled.get(slot.matchId);
    assert(fixture && meeting && sameOrder(fixture.candidateIds,[slot.matchId]) &&
      slot.teamsPending===(fixture.status!=='matched') && meeting.bestOf===fixture.bestOf &&
      meeting.stageId===fixture.stageId,'dl31_registered_slot_mismatch');
    return {...slot,stageId:fixture.stageId,bestOf:fixture.bestOf,
      teamIds:[...new Set([...fixture.teamIds,...meeting.teamIds])]};
  });
  assert(result.length===evidence.plannedSeries && result.length===schedule.plannedSeries &&
    new Set(result.map(row=>row.matchId)).size===scheduled.size &&
    new Set(result.map(row=>row.slot)).size===official.size &&
    result.length===scheduled.size && result.length===official.size,'dl31_registered_slot_count_mismatch');
  return result;
}

function nativeIds(game) {
  const values = [game.dota_match_id,game.steam_match_id].filter(value=>value!=null);
  return values.map(value=>{
    assert(typeof value==='string' || Number.isSafeInteger(value),'pandascore_unsafe_native_id');
    return id(String(value));
  });
}

function playedMaps({row,stage,fetchedAt},slot,firstStart,registeredAt) {
  const parsed = PandaResultMatchSchema.safeParse(row);
  if (!parsed.success || stage.id!==slot.stageId || row.number_of_games!==slot.bestOf ||
      row.match_type!=='best_of' || !parsed.data.games) return {mapIds:[],reason:'PANDASCORE_SLOT_METADATA_CONFLICT'};
  const {id:matchId,opponents,games,status,forfeit} = parsed.data;
  const teams = opponents.map(team=>team.opponent.id);
  const rawByPosition = new Map(row.games.map(game=>[game.position,game]));
  const ordered = [...games].sort((a,b)=>a.position-b.position);
  if (new Set(games.map(game=>game.id)).size!==games.length || rawByPosition.size!==games.length ||
    games.some(game=>game.match_id!==matchId || game.position>slot.bestOf)) {
    return {mapIds:[],reason:'PANDASCORE_GAME_IDENTITY_CONFLICT'};
  }
  const empty = game=>['not_started','canceled'].includes(game.status) && game.finished!==true &&
    !game.begin_at && !game.end_at && !game.winner?.id &&
    rawByPosition.get(game.position).dota_match_id==null && rawByPosition.get(game.position).steam_match_id==null;
  if ((forfeit===true || status==='canceled') && games.every(empty)) return {mapIds:[],technical:true};
  if (teams.length!==2 || new Set(teams).size!==2 || !slot.teamIds.every(value=>teams.includes(value))) {
    return {mapIds:[],reason:'PANDASCORE_PARTICIPANTS_CONFLICT'};
  }
  if (status!=='finished' || forfeit!==false) return {mapIds:[],reason:'PANDASCORE_SERIES_NOT_FINISHED'};

  const mapIds = [];
  const pandaMapTimes = [];
  let lastEnd = firstStart;
  for (const game of ordered) {
    if (empty(game)) continue;
    if (game.position!==mapIds.length+1 || game.status!=='finished' || game.finished!==true ||
      game.forfeit!==false || !game.begin_at || !game.end_at || game.begin_at<lastEnd ||
      game.end_at<=game.begin_at || game.end_at>fetchedAt || game.end_at>=window.untilExclusive) {
      return {mapIds,reason:'PANDASCORE_PLAYED_MAPS_UNVERIFIED'};
    }
    let claims;
    try { claims = new Set(nativeIds(rawByPosition.get(game.position))); }
    catch { return {mapIds,reason:'PANDASCORE_NATIVE_MAP_ID_UNVERIFIED'}; }
    if (claims.size!==1) return {mapIds,reason:'PANDASCORE_NATIVE_MAP_ID_UNVERIFIED'};
    const [mapId] = claims;
    mapIds.push(mapId);
    pandaMapTimes.push({mapId,startedAt:game.begin_at,completedAt:game.end_at});
    lastEnd = game.end_at;
  }
  const minimum = slot.bestOf===2 ? 2 : Math.floor(slot.bestOf/2)+1;
  if (row.begin_at!=null && pandaMapTimes.length) {
    const time=seriesStartTime.safeParse(row.begin_at);
    if (!time.success || Date.parse(time.data)<=Date.parse(registeredAt) ||
      Date.parse(time.data)>Date.parse(pandaMapTimes[0].startedAt)) {
      return {mapIds,reason:'PANDASCORE_SERIES_START_CONFLICT'};
    }
  }
  return mapIds.length>=minimum && new Set(mapIds).size===mapIds.length
    ? {mapIds,pandaMapTimes} : {mapIds,reason:'PANDASCORE_MAP_COUNT_CONFLICT'};
}

export async function reconcileDl31FinalSlots(registration,report,native,shared,manifest,loadBody) {
  const {receiptSha256,evidence} = registration;
  assert.equal(sha(JSON.stringify(registration.inventory)),evidence.exclusionUnionSha256,
    'dl31_registered_exclusions_sha_mismatch');
  assert(native.registrationSha256===receiptSha256 && native.leagueId===evidence.openDotaLeagueId &&
    native.valveObservedAt>=window.untilExclusive && native.exposure.observedAt===shared.observedAt &&
    sameOrder(native.exposure.revisions,shared.revisions) &&
    native.exposure.inventorySha256===sha(JSON.stringify(shared.inventory)),'dl31_final_native_scope_mismatch');
  assert(manifest.format==='dl31-panda-final-pages-v1' && manifest.receiptSha256===receiptSha256 &&
    Array.isArray(manifest.pages),'dl31_final_pages_manifest_mismatch');
  const slots = registeredDl31Slots(registration,report);
  const scope = {window,stages:report.schedule.stages,pandaScoreEditionId:evidence.pandaScoreEditionId,observedAt:shared.observedAt};
  const {meetings,checkedStages} = await readPandaFinalPages(scope,manifest.pages,loadBody);
  const namespaces = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
  const exclusionSets = inventory=>Object.fromEntries(namespaces.map(key=>[key,new Set(inventory[key])]));
  const registered = exclusionSets(registration.inventory), current = exclusionSets(shared.inventory);
  const hits = (ids,inventory)=>Object.fromEntries(namespaces.map(key=>[key,ids[key].filter(value=>inventory[key].has(value))]));
  const slotResults = slots.map(slot=>{
    const entry = meetings.get(slot.matchId);
    const observed = entry ? playedMaps(entry,slot,evidence.firstScheduledAt,registration.registeredAt) : {mapIds:[],reason:'PANDASCORE_SLOT_MISSING'};
    const nodes = native.series.filter(series=>series.mapIds.some(mapId=>observed.mapIds.includes(mapId)));
    const linked = nodes.length===1 && sameOrder(nodes[0].mapIds,observed.mapIds) && nodes[0].bestOf===slot.bestOf ? nodes[0] : null;
    const reasons = observed.reason ? [observed.reason] : [];
    if (!observed.technical && !linked && !observed.reason) reasons.push('VALVE_PANDASCORE_MAP_SEQUENCE_UNVERIFIED');
    if (linked) reasons.push(...linked.reasons.filter(reason=>!exposureReasons.has(reason)));
    const refs = {
      pandaScoreMeetingIds:[slot.matchId],mapIds:[...new Set([...observed.mapIds,...(linked?.mapIds ?? [])])],
      openDotaSeriesIds:linked?.openDotaSeriesIds ?? []
    };
    const excluded = {registered:hits(refs,registered),shared:hits(refs,current)};
    if (!linked && nodes.some(series=>series.mapIds.some(mapId=>registered.mapIds.has(mapId)||current.mapIds.has(mapId)) ||
        series.openDotaSeriesIds.some(seriesId=>registered.openDotaSeriesIds.has(seriesId)||current.openDotaSeriesIds.has(seriesId)))) {
      reasons.push('POSSIBLE_EXPOSURE_IN_UNBOUND_SERIES');
    }
    const hasExclusion = Object.values(excluded).some(source=>Object.values(source).some(ids=>ids.length));
    const membershipConfirmed = Boolean(linked && !reasons.length);
    return {slot:slot.slot,pandaScoreMeetingId:slot.matchId,bestOf:slot.bestOf,
      mapIds:observed.mapIds,...(observed.pandaMapTimes && {pandaMapTimes:observed.pandaMapTimes}),valveNodeId:linked?.valveNodeId ?? null,
      openDotaSeriesId:linked?.openDotaSeriesIds.length===1 ? linked.openDotaSeriesIds[0] : null,membershipConfirmed,
      status:hasExclusion?'excluded_whole_series':reasons.length?'slot_review_required':
        observed.technical?'technical_no_maps':'bound_native_series',reasons,excluded,
      technicalNoMaps:observed.technical===true};
  });
  const claims = Map.groupBy(slotResults.filter(slot=>slot.valveNodeId!==null),slot=>slot.valveNodeId);
  const mapClaims = new Map();
  for (const slot of slotResults) for (const mapId of slot.mapIds) {
    const other = mapClaims.get(mapId);
    if (other) {
      for (const result of [other,slot]) if (!result.reasons.includes('PANDASCORE_MAP_REUSED')) result.reasons.push('PANDASCORE_MAP_REUSED');
    } else mapClaims.set(mapId,slot);
  }
  for (const slot of slotResults) {
    if (slot.valveNodeId!==null && claims.get(slot.valveNodeId).length>1) slot.reasons.push('VALVE_NODE_REUSED');
    if (slot.reasons.length) {
      slot.membershipConfirmed = false;
      if (slot.status !== 'excluded_whole_series') slot.status = 'slot_review_required';
    }
  }
  const known = new Set(slots.map(slot=>slot.matchId));
  const missingStages = scope.stages.filter(stage=>!checkedStages.includes(stage.id)).map(stage=>stage.id);
  const unregisteredPandaScoreMeetings = [...meetings.keys()].filter(matchId=>!known.has(matchId));
  const unboundValveNodes = native.series.filter(series=>!claims.has(series.valveNodeId)).map(series=>series.valveNodeId);
  const denominatorVerified = !missingStages.length && !unregisteredPandaScoreMeetings.length && !unboundValveNodes.length &&
    !native.unmatchedFirstArchiveMapIds.length && slotResults.every(slot=>slot.membershipConfirmed || slot.technicalNoMaps);
  return {format:'dl31-final-slot-reconciliation-v1',receiptSha256,leagueId:native.leagueId,checkedStages,missingStages,
    unregisteredPandaScoreMeetings,unboundValveNodes,unmatchedFirstArchiveMapIds:native.unmatchedFirstArchiveMapIds,
    exposure:{registeredSha256:evidence.exclusionUnionSha256,shared:native.exposure},
    slots:slotResults,denominatorVerified,
    playedMapCount:denominatorVerified?slotResults.reduce((total,row)=>total+row.mapIds.length,0):null,
    evaluationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  let db;
  try {
    const [receipt,scheduleDir,firstDir,firstSha,valvePath,valveSha,finalPath,finalSha,...extra] = process.argv.slice(2);
    assert(receipt && scheduleDir && firstDir && firstSha && valvePath && valveSha && finalPath && finalSha && !extra.length,
      'dl31_final_reconciliation_arguments_required');
    [receipt,firstSha,valveSha,finalSha].forEach(hash);
    db = createDatabase(process.env.DATABASE_URL);
    const registration = await readDl31Registration(db,receipt);
    assert(registration,'dl31_registration_receipt_required');
    const shared = await sharedExposure(process.env.RESEARCH_DATABASE_URL);
    const [report,native,{bytes}] = await Promise.all([
      readVerifiedDl31Report(scheduleDir,registration.evidence.scheduleSha256),
      readDl31FirstReconciliation(firstDir,firstSha,valvePath,valveSha,shared),
      bounded(finalPath,1048576,finalSha)
    ]);
    const reconciled = await reconcileDl31FinalSlots(registration,report,native,shared,decode(bytes),async digest=>{
      hash(digest);
      return (await bounded(join(dirname(finalPath),digest+'.json'),16777216,digest)).bytes;
    });
    console.log(JSON.stringify({...reconciled,firstArchiveSha256:firstSha,valveManifestSha256:valveSha,
      scheduleSha256:registration.evidence.scheduleSha256,finalManifestSha256:finalSha},null,2));
  } catch (error) {
    const code = error?.message;
    console.error(JSON.stringify({status:'reconciliation_blocked',reason:typeof code==='string' && /^[a-z0-9_]+$/.test(code)
      ? code : 'invalid_final_evidence'}));
    process.exitCode = 1;
  } finally { await db?.destroy(); }
}
