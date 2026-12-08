import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase, PlayerCatalogueRepository, resolveIdentity, sql} from '../../packages/db/dist/index.js';
import {readAccountEvidence} from '../../packages/db/dist/identity-repository.js';
import {SCHEDULE_PAGE_LIMIT} from '../../packages/contracts/dist/index.js';
import {UpcomingService} from '../../apps/api/dist/modules/upcoming/service.js';
import {canonicalSides, score} from './bo3-canonical-elo-development.mjs';
import {candidateId} from './bo3-player-history-contract.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {decodeHistory, feedHistoryRevision, readPinnedHistory} from './dl30-shared-history.mjs';
import playoff from './dl30-playoff-bo3-policy.json' with {type:'json'};
import {runMonitorResults} from './review-upcoming-bo3-results.mjs';

const protectedSlots = new Set(playoff.slots);
const sha = value => createHash('sha256').update(value).digest('hex');

export async function loadMonitorHistory(env) {
  const frame = env.BO3_MONITOR_HISTORY_FILE
    ? decodeHistory(await readFile(env.BO3_MONITOR_HISTORY_FILE),feedHistoryRevision)
    : await readPinnedHistory(env.RESEARCH_DATABASE_URL,feedHistoryRevision);
  const {owners} = verifiedLinks({evidence:frame.history.identities,revision:frame.history.identityRevision});
  const frozen = BigInt(Date.parse(frame.frozenAt)) * 1000n;
  const blocked = new Set(frame.history.maps.filter(m => !m.seriesKey || !m.isPro ||
    [m.completedAtUs,m.labelVerifiedAtUs,m.fetchedAtUs].some(t => BigInt(t) >= frozen)).map(m => m.seriesKey));
  const history = frame.history.maps.filter(m => !blocked.has(m.seriesKey)).flatMap(m => {
    const sides = canonicalSides(m,owners);
    return sides ? [{...m,...sides}] : [];
  });
  return {owners,history,frozenAt:frame.frozenAt,digest:feedHistoryRevision.artifactSha256};
}

async function capture(db, match, source, getHistory) {
  const id = match.providerMatchId;
  if (protectedSlots.has(id)) return 'registered_study';
  if (!match.scheduledAt || !match.eventSeries) return 'awaiting_schedule';
  if (match.opponents.length !== 2) return 'awaiting_opponents';
  const teamIds = match.opponents.map(t => t.providerTeamId);
  if (teamIds[0] === teamIds[1]) return 'conflicting_opponents';

  return db.transaction().execute(async tx => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('bo3-monitor:' || ${id}::text,0))`.execute(tx);
    if ((await sql`SELECT 1 FROM bo3_monitor_forecasts WHERE provider_match_id=${id}`.execute(tx)).rows.length) return 'already_saved';
    const {rows:[obs]} = await sql`SELECT b.id::text, b.provider_tournament_id::text AS stage,
        b.provider_edition_id::text AS edition, b.opponents, b.scheduled_at,
        coalesce(s.source_payload_sha256,p.source_payload_sha256) AS sha,
        coalesce(s.source_fetched_at,p.source_fetched_at) AS fetched,
        coalesce(s.source_endpoint,p.source_endpoint) AS endpoint,
        (SELECT min(scheduled_at) FROM bo3_readiness_observations WHERE provider_match_id=b.provider_match_id) AS deadline
      FROM bo3_readiness_observations b
      LEFT JOIN upcoming_source_observations s ON s.id=b.schedule_observation_id
      LEFT JOIN upcoming_page_observations p ON p.id=b.page_observation_id
      WHERE b.provider_match_id=${id} ORDER BY b.observed_at DESC,b.id DESC LIMIT 1`.execute(tx);
    if (!obs || obs.sha !== source.payloadSha256 || obs.fetched.toISOString() !== source.fetchedAt ||
        obs.endpoint !== source.endpoint || obs.edition !== match.eventSeries.providerEventSeriesId ||
        obs.stage !== match.tournament.providerTournamentId || obs.scheduled_at?.toISOString() !== match.scheduledAt ||
        JSON.stringify(obs.opponents.map(t => t.providerTeamId)) !== JSON.stringify(teamIds)) return 'schedule_changed';
    if (Date.parse(source.fetchedAt) >= obs.deadline.getTime()) return 'closed';

    const {rows:bindings} = await sql`SELECT DISTINCT ON (b.provider_team_id) b.provider_team_id::text AS team,
        b.id::text, b.owner_user_id, b.binding, b.recorded_at
      FROM expected_roster_catalogue_bindings b JOIN app_users u ON u.id=b.owner_user_id
      WHERE u.is_active AND u.account_role='owner' AND b.provider_team_id=ANY(${teamIds}::bigint[])
      ORDER BY b.provider_team_id,b.revision DESC`.execute(tx);
    const sides = teamIds.map(team => bindings.find(b => b.team === team));
    if (sides.some(b => !b?.binding.usable || b.binding.players?.length !== 5 ||
        b.recorded_at >= obs.fetched || b.binding.players.some(p => p.identityStatus !== 'verified'))) return 'awaiting_verified_lineups';
    const players = sides.flatMap(b => b.binding.players);
    const accounts = players.map(p => p.accountId);
    if (new Set(accounts).size !== 10 || new Set(players.map(p => p.playerId)).size !== 10) return 'unverified_identity';
    const evidence = await readAccountEvidence(tx,accounts);
    const observedEvidence = evidence.filter(row => Date.parse(row.fetchedAt) <= obs.fetched.getTime());
    const catalogue = new PlayerCatalogueRepository(tx);
    const identityProofs = [];
    for (const player of players) {
      const proof = resolveIdentity(observedEvidence,player.accountId,null);
      const link = await catalogue.link(sides[0].owner_user_id,player.providerPlayerId);
      if (proof.status !== 'verified' || proof.playerId !== player.playerId ||
          resolveIdentity(evidence,player.accountId,null).playerId !== player.playerId || link.rows.length !== 1 ||
          link.rows[0].playerId !== player.playerId || link.rows[0].accountId !== player.accountId) return 'unverified_identity';
      identityProofs.push({accountId:player.accountId,observations:proof.observationIds,link:link.rows[0].decisionId});
    }
    const frame = await getHistory();
    if (!(Date.parse(frame.frozenAt) < obs.fetched.getTime())) return 'history_after_cutoff';
    if (players.some(p => frame.owners.get(p.accountId) !== p.playerId)) return 'unverified_identity';
    const cutoffAtUs = String(BigInt(obs.fetched.getTime()) * 1000n);
    const result = score(frame.history,{mapIds:[],seriesKey:'pandascore:'+id,cutoffAtUs,
      teamA:sides[0].binding.players,teamB:sides[1].binding.players});
    if (result.candidate === null) return 'insufficient_history';
    const body = JSON.stringify({format:'bo3-private-monitor-v1',model:candidateId,providerMatchId:id,
      edition:obs.edition,stage:obs.stage,teamIds,scheduledAt:match.scheduledAt,cutoffAtUs,
      historySha256:frame.digest,readinessId:obs.id,scheduleSource:source,bindingIds:sides.map(b => b.id),
      identityProofs,teamA:result.teamA,teamB:result.teamB,candidate:result.candidate,direct:result.direct});
    const inserted = await sql`WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
      INSERT INTO bo3_monitor_forecasts(provider_match_id,readiness_id,captured_at,deadline,snapshot_text,snapshot_sha256)
      SELECT ${id},${obs.id},at,${obs.deadline},${body},${sha(body)} FROM stamp
      WHERE at < ${obs.deadline} AND at >= ${obs.fetched} AND at < ${obs.fetched}::timestamptz + interval '5 minutes'
        AND ${obs.id}::bigint=(SELECT id FROM bo3_readiness_observations WHERE provider_match_id=${id}
                              ORDER BY observed_at DESC,id DESC LIMIT 1)
        AND NOT EXISTS (
          SELECT FROM (
            SELECT recorded_at,snapshot_text FROM upcoming_source_observations WHERE cache_key='schedule'
            UNION ALL SELECT recorded_at,snapshot_text FROM upcoming_page_observations
          ) later WHERE later.recorded_at>(SELECT observed_at FROM bo3_readiness_observations WHERE id=${obs.id})
            AND (later.snapshot_text::jsonb->'data') @> jsonb_build_array(jsonb_build_object('providerMatchId',${id}::text)))
      ON CONFLICT(provider_match_id) DO NOTHING RETURNING provider_match_id`.execute(tx);
    return inserted.rows.length ? 'saved' : 'outside_capture_window';
  });
}

// Read the validated upcoming catalogue only. A partial page scan is explicit in the report.
export async function collectUpcomingBo3(db, schedule, loadHistory) {
  let history;
  const getHistory = () => history ??= loadHistory();
  const matches = new Map(), conflicts = new Set();
  let pages = 0, coverage = 'page_limit';
  for (let page=1; page<=SCHEDULE_PAGE_LIMIT; page++) {
    const {snapshot,status,reason} = await schedule(page);
    if (status !== 'ready' || !snapshot || reason) { coverage='page_unavailable'; break; }
    pages++;
    for (const match of snapshot.data) {
      const previous = matches.get(match.providerMatchId);
      if (previous && JSON.stringify(previous.match) !== JSON.stringify(match)) conflicts.add(match.providerMatchId);
      matches.set(match.providerMatchId,{match,source:snapshot.source});
    }
    if (snapshot.data.length < 20) { coverage='complete'; break; }
  }
  const slots = [];
  for (const [id,{match,source}] of matches) {
    if (conflicts.has(id)) { slots.push({id,status:'conflicting_pages'}); continue; }
    if (match.status !== 'not_started' || match.seriesBestOf !== 3) continue;
    slots.push({id,stage:match.tournament.providerTournamentId,status:await capture(db,match,source,getHistory)});
  }
  return {coverage,pages,slots};
}

export async function runUpcomingBo3(db, env) {
  const {rows:[schema]} = await sql`SELECT to_regclass('public.bo3_monitor_forecasts') IS NOT NULL AS ready`.execute(db);
  assert(schema.ready,'BO3 monitoring requires migration 102');
  const upcoming = new UpcomingService(db,env.PANDASCORE_API_TOKEN);
  return collectUpcomingBo3(db,page => upcoming.schedule(true,page),() => loadMonitorHistory(env));
}

export async function registerUpcomingBo3Monitor(boss,db,env) {
  const queue = 'bo3-upcoming-monitor';
  await boss.createQueue(queue,{policy:'singleton',retryLimit:0});
  await boss.work(queue,async () => runUpcomingBo3(db,env));
  await boss.schedule(queue,'*/15 * * * *',{},{singletonKey:queue});
  const resultsQueue='bo3-monitor-results';
  await boss.createQueue(resultsQueue,{policy:'singleton',retryLimit:0});
  await boss.work(resultsQueue,async () => {
    const report=await runMonitorResults(db,env);
    return {forecasts:report.items.length,eligible:report.metrics.n,...(report.mapDelivery?{mapDelivery:{slot:report.mapDelivery.slot,status:report.mapDelivery.status,reason:report.mapDelivery.reason}}:{})};
  });
  await boss.schedule(resultsQueue,'5,20,35,50 * * * *',{},{singletonKey:resultsQueue});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  assert(process.env.DATABASE_URL,'DATABASE_URL required');
  const db = createDatabase(process.env.DATABASE_URL);
  try { console.log(JSON.stringify(await runUpcomingBo3(db,process.env))); }
  finally { await db.destroy(); }
}
