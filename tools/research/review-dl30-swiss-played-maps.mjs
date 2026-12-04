import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import {createDatabase} from '../../packages/db/dist/index.js';
import {parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {id,sha} from './exposure-ledger-core.mjs';
import {reviewSwissScheduleArchive} from './review-dl30-swiss-schedule-archive.mjs';

function providerId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  try { return id(String(value)); } catch { return null; }
}

function inspectMeeting(scope,scheduled,entry) {
  const {row,stage,bodySha256,fetchedAt} = entry;
  const matchId = providerId(row.id);
  const reasons = [];
  const result = {matchId,stageId:stage.id,round:stage.round,bodySha256,fetchedAt,
    providerStatus:row.status,forfeit:row.forfeit ?? null,
    reportedGames:Array.isArray(row.games) ? row.games.map(g => ({providerGameId:providerId(g?.id),
      position:g?.position ?? null,status:g?.status ?? null})) : null,maps:[],reasons};
  if (!scheduled) reasons.push('MISSING_FROM_UPCOMING_ARCHIVE');
  if (stage.round === null) reasons.push('ROUND_EVIDENCE_REQUIRED');
  if (scheduled && (scheduled.roundConflict || scheduled.observations.some(o => o.stageId !== stage.id)))
    reasons.push('STAGE_CONFLICT');
  if (row.number_of_games !== 3) { reasons.push('NOT_BO3'); return result; }
  const teams = Array.isArray(row.opponents) ? row.opponents.map(o => providerId(o?.opponent?.id)) : [];
  if (teams.length !== 2 || teams.includes(null) || teams[0] === teams[1]) {
    reasons.push('TEAM_IDS_UNVERIFIED'); return result;
  }
  if (scheduled?.observations.some(o => o.teamIds.some(team => !teams.includes(team)))) reasons.push('PARTICIPANTS_CHANGED');
  const checked = checkPandaSeriesResult(row,{id:matchId,teamA:teams[0],teamB:teams[1]},fetchedAt);
  if (checked.status !== 'verified_provider_result') { reasons.push(checked.reason); return result; }
  const played = new Set(checked.providerGameIds);
  if (row.games.some(g => !played.has(providerId(g.id)) &&
      (g.finished === true || g.dota_match_id != null || g.steam_match_id != null))) {
    reasons.push('UNPLAYED_SLOT_CONFLICT'); return result;
  }
  if (checked.startedAt < scope.firstSeriesStartLowerBound || checked.endedAt >= scope.window.untilExclusive)
    reasons.push('SERIES_OUTSIDE_WINDOW');
  const byId = new Map(row.games.map(game => [providerId(game.id),game]));
  for (const providerGameId of checked.providerGameIds) {
    const game = byId.get(providerGameId);
    const nativeFields = [game.dota_match_id,game.steam_match_id].filter(v => v != null).map(providerId);
    const native = nativeFields.length && !nativeFields.includes(null) && new Set(nativeFields).size === 1
      ? nativeFields[0] : null;
    if (!native && !reasons.includes('NATIVE_MAP_ID_UNVERIFIED')) reasons.push('NATIVE_MAP_ID_UNVERIFIED');
    result.maps.push({position:game.position,providerGameId,nativeMapId:native});
  }
  return result;
}

export function swissFinalPageUrl(stageId,page) {
  const url = new URL('https://api.pandascore.co/tournaments/'+id(stageId)+'/matches');
  url.search = new URLSearchParams({sort:'id',per_page:'100',page:String(page)});
  return url;
}

export function finalPageMeetingId(row,editionId,stageId) {
  const matchId = providerId(row?.id);
  assert(matchId && providerId(row.tournament_id) === stageId && providerId(row.serie_id) === editionId &&
    providerId(row.league_id) === '4125' && row.videogame?.slug === 'dota-2','foreign_or_duplicate_swiss_meeting');
  return matchId;
}

export async function readPandaFinalPages(scope,pagesInput,loadBody) {
  const meetings = new Map();
  const checkedStages = [];
  let pageCount = 0;
  for (const stage of scope.stages) {
    const pages = pagesInput.filter(p => p.stageId === stage.id).sort((a,b) => a.page-b.page);
    if (!pages.length) continue;
    const total = pages[0].total;
    assert(Number.isSafeInteger(total) && total >= 0 && pages.length === Math.max(1,Math.ceil(total/100)),
      'incomplete_swiss_final_pages');
    let previousId = 0n;
    for (const [index,p] of pages.entries()) {
      const url = swissFinalPageUrl(stage.id,index+1);
      assert(p.url === url.href && p.httpStatus === 200 && p.page === index+1 && p.perPage === 100 &&
        p.total === total && p.hasNext === (index+1 < pages.length),'swiss_final_page_scope_mismatch');
      assert(new Date(p.fetchedAt).toISOString() === p.fetchedAt && p.fetchedAt >= scope.window.untilExclusive &&
        p.fetchedAt <= scope.observedAt,'swiss_final_page_clock');
      assert(typeof p.bodySha256 === 'string' && /^[0-9a-f]{64}$/.test(p.bodySha256),'invalid_swiss_final_digest');
      const bytes = await loadBody(p.bodySha256);
      assert.equal(sha(bytes),p.bodySha256,'swiss_final_body_changed');
      const rows = parseBindingEvidenceJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      assert(Array.isArray(rows) && rows.length === Math.min(100,total-index*100),'swiss_final_page_size');
      for (const row of rows) {
        const matchId = finalPageMeetingId(row,scope.pandaScoreEditionId,stage.id);
        assert(!meetings.has(matchId),'foreign_or_duplicate_swiss_meeting');
        assert(BigInt(matchId) > previousId,'swiss_final_pagination_order');
        previousId = BigInt(matchId);
        meetings.set(matchId,{row,stage,bodySha256:p.bodySha256,fetchedAt:p.fetchedAt});
      }
    }
    pageCount += pages.length;
    checkedStages.push(stage.id);
  }
  assert.equal(pageCount,pagesInput.length,'unregistered_swiss_final_stage');
  return {meetings,checkedStages};
}

// Missing, extra, cancelled and technical meetings all remain visible in the comparison.
export async function reconcileSwissPlayedMaps(scope,manifest,loadBody) {
  assert(scope.status === 'swiss_schedule_archive_reviewed' && scope.observedAt >= scope.window.untilExclusive,
    'closed_registered_swiss_window_required');
  assert(manifest.format === 'dl30-swiss-final-pages-v1' && manifest.receiptSha256 === scope.receiptSha256 &&
    Array.isArray(manifest.pages),'unexpected_swiss_final_manifest');
  const scheduled = new Map(scope.matches.map(m => [m.matchId,m]));
  const {meetings:raw,checkedStages} = await readPandaFinalPages(scope,manifest.pages,loadBody);
  const meetings = new Map([...raw].map(([matchId,entry])=>[matchId,inspectMeeting(scope,scheduled.get(matchId),entry)]));
  const identities = new Map();
  for (const meeting of meetings.values()) {
    for (const m of meeting.maps) {
      for (const [namespace,value] of [['panda',m.providerGameId],['native',m.nativeMapId]]) {
        if (value === null) continue;
        const key = namespace+'/'+value;
        const previous = identities.get(key);
        if (previous) {
          for (const ref of new Set([previous,meeting]))
            if (!ref.reasons.includes('DUPLICATE_MAP_ID')) ref.reasons.push('DUPLICATE_MAP_ID');
        } else identities.set(key,meeting);
      }
    }
  }
  return {format:'dl30-swiss-played-map-review-v1',receiptSha256:scope.receiptSha256,checkedAt:scope.observedAt,
    checkedStages,missingStages:scope.stages.filter(s => !checkedStages.includes(s.id)).map(s => s.id),
    missingFromFinalPages:scope.matches.filter(m => !meetings.has(m.matchId)).map(m => m.matchId),
    meetings:[...meetings.values()],denominatorVerified:false,evaluationAllowed:false,activationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [receipt,file,digest,...extra] = process.argv.slice(2);
  assert(receipt && file && /^[a-f0-9]{64}$/.test(digest) && !extra.length && process.env.DATABASE_URL,
    'usage: review-dl30-swiss-played-maps.mjs RECEIPT_SHA256 MANIFEST MANIFEST_SHA256');
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const scope = await reviewSwissScheduleArchive(db,receipt);
    if (scope.status !== 'swiss_schedule_archive_reviewed' || scope.observedAt < scope.window.untilExclusive) {
      console.log(JSON.stringify({status:scope.status === 'swiss_schedule_archive_reviewed'
        ? 'swiss_stage_window_still_open' : scope.status,evaluationAllowed:false}));
    } else {
      const bytes = await readFile(file);
      assert.equal(sha(bytes),digest,'swiss_final_manifest_changed');
      const report = await reconcileSwissPlayedMaps(scope,parseBindingEvidenceJson(bytes.toString('utf8')),
        key => readFile(join(dirname(file),key+'.json')));
      console.log(JSON.stringify({...report,manifestSha256:digest},null,2));
    }
  } finally { await db.destroy(); }
}
