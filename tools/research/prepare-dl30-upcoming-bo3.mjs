import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {ScheduleCacheDataSchema, scheduleFreshnessReason} from '../../packages/contracts/dist/index.js';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {buildV1Features} from '../../packages/prediction/dist/v1-features.js';
import {readSnapshot} from './research-inputs.mjs';
import {pinned, sha} from './research-inputs.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {previouslyExposedMaps, reviewAdditionalHistory} from './dl30-round2-history-review.mjs';
import {localRoster, needsReserve, readPc2Publication, selectReserve} from './dl30-pc2-lineups.mjs';
import {historyRevision,loadSharedHistory} from './dl30-shared-history.mjs';

const historyAudit = ['.tools/dl30-round2-input-audit-r2.json',historyRevision.originAuditSha256];
const stage = '22545', edition = '11243';
const byId = (a,b) => a.length-b.length || a.localeCompare(b);

export function selectMeeting(matches, at, requested) {
  const future = matches.filter(m => m.eventSeries?.providerEventSeriesId===edition &&
    m.tournament.providerTournamentId===stage && m.seriesBestOf===3 && m.status==='not_started' &&
    m.scheduledAt && evidenceMicros(m.scheduledAt)>evidenceMicros(at))
    .sort((a,b)=>a.scheduledAt.localeCompare(b.scheduledAt) || byId(a.providerMatchId,b.providerMatchId));
  assert.equal(new Set(future.map(m=>m.providerMatchId)).size,future.length,'duplicate series on page');
  const paired = future.filter(m=>m.opponents.length===2 && m.opponents[0].providerTeamId!==m.opponents[1].providerTeamId);
  const meeting = requested ? future.find(m=>m.providerMatchId===requested) : paired[0] ?? future[0];
  return {futureCount:future.length, pairedCount:paired.length, meeting:meeting??null};
}

export function selectedSides(meeting, observed, bindings, cutoff, reserves=new Map()) {
  const ids = meeting.opponents.map(t=>t.providerTeamId);
  if (new Set(ids).size!==2) return {reason:'SCHEDULE_OPPONENTS_INCOMPLETE'};
  if (!observed) return {reason:'READINESS_OBSERVATION_MISSING'};
  assert.deepEqual(observed.map(s=>s.providerTeamId).sort(),ids.toSorted(),'readiness pair mismatch');
  const sides = [];
  for (const opponent of meeting.opponents) {
    const side = observed.find(s=>s.providerTeamId===opponent.providerTeamId);
    if (!side.rosterAvailable) return {reason:'TOURNAMENT_ROSTER_MISSING',providerTeamId:opponent.providerTeamId};
    if (!side.lineupReady) {
      const reserve = needsReserve(side) && reserves.get(side.providerTeamId);
      if (!reserve) return {reason:'LINEUP_UNCONFIRMED',providerTeamId:opponent.providerTeamId};
      sides.push({...opponent,...reserve});
      continue;
    }
    const b = bindings.find(b=>b.id===side.bindingId);
    assert(b?.usable && b.providerTeamId===side.providerTeamId && evidenceMicros(b.recordedAt)<evidenceMicros(cutoff),
      'invalid binding at schedule observation');
    assert(b.players.length===5 && b.players.every(p=>p.identityStatus==='verified' &&
      [p.playerId,p.accountId].every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id))), 'invalid selected five');
    sides.push({...opponent,teamId:b.teamId,bindingId:b.id,selectedAt:b.recordedAt,rosterObservationId:side.rosterObservationId,
      players:b.players.map(({playerId,accountId})=>({playerId,accountId}))});
  }
  const players = sides.flatMap(s=>s.players);
  if (sides[0].teamId===sides[1].teamId || ['accountId','playerId'].some(key=>new Set(players.map(p=>p[key])).size!==10))
    return {reason:'LINEUP_IDENTITY_CONFLICT'};
  return {sides:sides.sort((a,b)=>byId(a.teamId,b.teamId))};
}

export async function readScheduleInputs(db, pageId, requested, readReserve=readPc2Publication) {
  const {rows:[page]} = await db.query(`SELECT id,snapshot_text,snapshot_sha256,
    to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff,
    to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now
    FROM upcoming_source_observations WHERE cache_key='schedule' AND ($1::bigint IS NULL OR id=$1)
    ORDER BY recorded_at DESC,id DESC LIMIT 1`,[pageId]);
  assert(page && sha(page.snapshot_text)===page.snapshot_sha256,'missing or invalid schedule receipt');
  const snapshot = ScheduleCacheDataSchema.parse(JSON.parse(page.snapshot_text));
  assert(snapshot.source.endpoint.startsWith('/dota2/matches/upcoming?') && evidenceMicros(snapshot.source.fetchedAt)<=evidenceMicros(page.cutoff));
  const at = pageId ? page.cutoff : page.now;
  const {futureCount,pairedCount,meeting} = selectMeeting(snapshot.data,at,requested);
  const report = {format:'dl30-upcoming-bo3-input-v2',mode:pageId?'archived_page_replay':'latest_saved_page',
    forecastIssued:false,page:{id:page.id,sha256:page.snapshot_sha256,fetchedAt:snapshot.source.fetchedAt,cutoff:page.cutoff},
    checkedAt:at,futureCount,pairedCount,meeting};
  const stale = scheduleFreshnessReason(snapshot.source.fetchedAt,at);
  if (stale || !meeting) return {...report,status:'unavailable',reason:stale??'NO_MATCH_ON_PAGE'};
  if (meeting.opponents.length<2) return {...report,status:'awaiting_pairing',reason:'SWISS_PAIRING_PENDING'};
  if (meeting.opponents[0].providerTeamId===meeting.opponents[1].providerTeamId)
    return {...report,status:'unavailable',reason:'SCHEDULE_OPPONENTS_INCOMPLETE'};
  const {rows:[observed]} = await db.query(`SELECT opponents FROM bo3_readiness_observations
    WHERE schedule_observation_id=$1 AND provider_match_id=$2 AND observed_at=$3::timestamptz`,
    [page.id,meeting.providerMatchId,page.cutoff]);
  return resolveScheduleLineups(db,report,observed?.opponents,page.cutoff,readReserve);
}

export async function resolveScheduleLineups(db,report,opponents,cutoff,readReserve=readPc2Publication) {
  const {meeting}=report;
  const ids = opponents?.map(s=>s.bindingId).filter(Boolean)??[];
  const {rows:bindings} = await db.query(`SELECT id,provider_team_id AS "providerTeamId",team_id AS "teamId",
    to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt",
    binding->'usable' AS usable,binding->'players' AS players FROM expected_roster_catalogue_bindings WHERE id=ANY($1::bigint[])`,[ids]);
  const local = selectedSides(meeting,opponents,bindings,cutoff);
  if (local.reason!=='LINEUP_UNCONFIRMED' || !opponents.every(s=>s.lineupReady || needsReserve(s)))
    return {...report,...local};
  let publication;
  try {
    publication = await readReserve(cutoff);
  } catch {
    return {...report,...local,reserveStatus:'registry_read_failed'};
  }
  if (!publication) return {...report,...local,reserveStatus:'no_eligible_publication'};
  const reserves = new Map();
  for (const side of opponents.filter(needsReserve)) {
    const roster = await localRoster(db,side,stage,publication,cutoff);
    const reserve = selectReserve(side,publication,roster);
    if (!reserve) {
      let reserveStatus = 'five_not_verified';
      if (roster.some(p=>p.conflict)) reserveStatus = 'pc1_account_conflict';
      else if (roster.some(p=>!p.teamId)) reserveStatus = 'pc1_team_link_missing';
      return {...report,reason:'LINEUP_UNCONFIRMED',providerTeamId:side.providerTeamId,
        reserveStatus,publicationSha256:publication.sha256};
    }
    reserves.set(side.providerTeamId,reserve);
  }
  return {...report,...selectedSides(meeting,opponents,bindings,cutoff,reserves)};
}

export async function rebuildPreparationHistory() {
  const audit = await pinned(...historyAudit);
  const [inventory,exposed,reserved] = await Promise.all(['inventory','exposed','reserved'].map(k=>pinned(...audit.inputs[k])));
  const {history} = prepareReleaseHistory(inventory);
  assert(!history.syntheticOnly);
  const baseMaps = previouslyExposedMaps(history,exposed,reserved);
  const {maps} = await reviewAdditionalHistory({history,inventory,baseMaps,exposed,reserved});
  assert.equal(maps.length,audit.historyMaps);
  const sourceFingerprint = sha(JSON.stringify([inventory.fingerprint,maps.map(m=>m.matchId)]));
  return {format:'dl30-bo3-preparation-history-v1',candidate:audit.candidate,frozenAt:inventory.source.request.snapshotAt,
    history:{...history,maps,sourceFingerprint}};
}

export function loadPreparationHistory() {
  return loadSharedHistory({url:process.env.RESEARCH_DATABASE_URL,rebuild:rebuildPreparationHistory});
}

export async function attachHistory(report, load=loadPreparationHistory, revisionManifest=historyRevision) {
  if (!report.sides) return {...report,status:report.status??'unavailable'};
  const {candidate,frozenAt,history} = await load();
  const cutoff = evidenceMicros(report.inputCutoff??report.page.cutoff);
  assert(BigInt(history.snapshotAtUs)<cutoff);
  const [a,b] = report.sides;
  const hasReserve = report.sides.some(side=>side.publicationSha256);
  const revision = report.sides.map(side=>side.bindingId ?? [side.publicationSha256,side.providerTeamId,side.bindingRevision].join(':')).join('/');
  const feature = buildV1Features({...history,snapshotAtUs:String(cutoff)},{
    schemaVersion:1,targetMatchId:null,cutoffAtUs:String(cutoff),teamA:a.players,teamB:b.players,
    lineup:{basis:'expected',source:hasReserve?'pc1_bindings_with_pc2_reserve':'expected_roster_catalogue_bindings',revision,
      selectedAtUs:String([a,b].map(s=>evidenceMicros(s.selectedAt)).reduce((x,y)=>x>y?x:y))}});
  return {...report,status:feature.status,reasons:feature.reasons,historyAudit,historyFrozenAt:frozenAt,
    historyArtifactSha256:revisionManifest.artifactSha256,candidate,feature};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [output,pageId,requested,...rest] = process.argv.slice(2);
  assert(output && !rest.length && [pageId,requested].every(x=>x===undefined || /^[1-9]\d*$/.test(x)),
    'usage: prepare-dl30-upcoming-bo3.mjs NEW_OUTPUT [SAVED_PAGE_ID [MEETING_ID]]');
  assert(['localhost','127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname),'local database required');
  const inputs = await readSnapshot(process.env.DATABASE_URL,db=>readScheduleInputs(db,pageId??null,requested));
  const report = await attachHistory(inputs);
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(JSON.stringify({page:report.page.id,meeting:report.meeting?.providerMatchId,future:report.futureCount,paired:report.pairedCount,
    status:report.status,reasons:report.reasons??[report.reason],minimumMaps:report.feature?.coverage.minimumPlayerMaps,sha256:sha(bytes)}));
}
