import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {createDatabase, sql} from '../../packages/db/dist/index.js';
import {SCHEDULE_PAGE_LIMIT} from '../../packages/contracts/dist/index.js';
import {UpcomingService} from '../../apps/api/dist/modules/upcoming/service.js';
import playoff from './dl30-playoff-bo3-policy.json' with {type:'json'};
import {runMonitorResults} from './review-upcoming-bo3-results.mjs';
import {loadMonitorHistory, prepareBo3} from './bo3-monitor-input.mjs';
export {loadMonitorHistory};

const protectedSlots = new Set(playoff.slots);
const sha = value => createHash('sha256').update(value).digest('hex');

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

    const prepared=await prepareBo3(tx,match,source,obs,getHistory);
    if(typeof prepared==='string')return prepared;
    const body=JSON.stringify({format:'bo3-private-monitor-v1',...prepared});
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
