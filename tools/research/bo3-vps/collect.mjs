import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sql} from '../../../packages/db/dist/index.js';
import {ScheduleCacheDataSchema,scheduleFreshnessReason,schedulePageEndpoint} from '../../../packages/contracts/dist/index.js';
import playoff from '../dl30-playoff-bo3-policy.json' with {type:'json'};
import {prepareBo3} from '../bo3-monitor-input.mjs';
import {stageSides} from './rosters.mjs';

const sha=data=>createHash('sha256').update(data).digest('hex');
const latest=sql`SELECT id FROM schedule_feed.pages ORDER BY fetched_at DESC LIMIT 1`;

async function save(tx,match,page,source,deadline,frame,release,lineups) {
  const id=match.providerMatchId;
  if(playoff.slots.includes(id))return 'registered_study';
  if(!match.scheduledAt || !match.eventSeries || !deadline)return 'awaiting_schedule';
  if(match.opponents.length!==2)return 'awaiting_opponents';
  const teams=match.opponents.map(t=>t.providerTeamId);
  if(teams[0]===teams[1])return 'conflicting_opponents';
  const {rows:[saved]}=await sql`SELECT snapshot_text::jsonb->'teamIds' AS teams
    FROM bo3_watch.forecasts WHERE meeting=${id}`.execute(tx);
  if(saved)return teams.every(t=>saved.teams.includes(t))?'already_saved':'changed_opponents';
  if(deadline.getTime()<=Date.parse(page.checked))return 'closed';
  const obs={id:page.id,edition:match.eventSeries.providerEventSeriesId,
    stage:match.tournament.providerTournamentId,fetched:new Date(source.fetchedAt)};
  const prepared=await prepareBo3(tx,match,source,obs,()=>frame,frame.identities,
    (ids,bindings)=>stageSides(tx,obs,ids,bindings,frame.owners,lineups));
  if(typeof prepared==='string')return prepared;
  const {readinessId:pageId,...snapshot}=prepared;
  const supplemental=snapshot.rosterEvidence??[];
  const body=JSON.stringify({format:'bo3-vps-monitor-v1',pageId,release,pageSha256:page.digest,...snapshot});
  const result=await sql`WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
    INSERT INTO bo3_watch.forecasts(meeting,page_id,captured_at,deadline,snapshot_text,snapshot_sha256)
    SELECT ${id},${page.id},at,${deadline},${body},${sha(body)} FROM stamp
    WHERE at<${deadline} AND at>=${obs.fetched} AND at<${obs.fetched}::timestamptz+interval '5 minutes'
      AND (${latest})=${page.id}
      AND NOT EXISTS (SELECT FROM expected_roster_catalogue_bindings b JOIN app_users u ON u.id=b.owner_user_id
        WHERE u.is_active AND u.account_role='owner'
        AND b.provider_team_id=ANY(${supplemental.map(r=>r.team)}::bigint[]))
      AND NOT EXISTS (SELECT FROM provider_player_links old JOIN provider_player_links newer
        ON newer.owner_user_id=old.owner_user_id AND newer.external_player_id=old.external_player_id AND newer.id>old.id
        WHERE old.id=ANY(${supplemental.flatMap(r=>r.players.map(p=>p.decision))}::bigint[]))
      ON CONFLICT DO NOTHING RETURNING meeting`.execute(tx);
  return result.rows.length?'saved':'outside_capture_window';
}

export async function collect(db,frame,release) {
  assert(/^[a-f0-9]{64}$/.test(release));
  return db.transaction().execute(async tx=>{
    await sql`SELECT pg_advisory_xact_lock(304091,309)`.execute(tx);
    const {rows:[page]}=await sql`SELECT id::text,snapshot_text AS body,snapshot_sha256 AS digest,
      fetched_at,recorded_at,to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked
      FROM schedule_feed.pages WHERE id=(${latest})`.execute(tx);
    assert(page && sha(page.body)===page.digest,'bad_schedule');
    const {data,source}=ScheduleCacheDataSchema.parse(JSON.parse(page.body));
    assert(source.endpoint===schedulePageEndpoint(1) && source.fetchedAt===page.fetched_at.toISOString() &&
      page.fetched_at<=page.recorded_at && page.recorded_at.getTime()<=Date.parse(page.checked),'bad_schedule');
    assert(!scheduleFreshnessReason(source.fetchedAt,page.checked),'stale_schedule');
    assert(new Set(data.map(m=>m.providerMatchId)).size===data.length,'duplicate_fixture');
    const {rows:[prior]}=await sql`SELECT max(page_id)::text AS last FROM bo3_watch.cycles`.execute(tx);
    if(prior.last===page.id)return {status:'already_processed',page:page.id};
    assert(BigInt(prior.last??0)<BigInt(page.id),'schedule_reversed');
    // Include missed pages and one-sided fixtures. A postponed match cannot extend its deadline.
    await sql`INSERT INTO bo3_watch.deadlines(meeting,deadline)
      SELECT DISTINCT (m->>'providerMatchId')::bigint,(m->>'scheduledAt')::timestamptz
      FROM schedule_feed.pages p CROSS JOIN LATERAL jsonb_array_elements(p.snapshot_text::jsonb->'data') m
      WHERE p.id>${prior.last??0} AND p.id<=${page.id} AND m->>'scheduledAt' IS NOT NULL
        AND m->>'status'='not_started' AND m->>'seriesBestOf'='3' ON CONFLICT DO NOTHING`.execute(tx);
    const slots=[];
    for(const match of data.filter(m=>m.status==='not_started' && m.seriesBestOf===3)) {
      const id=match.providerMatchId;
      const {rows:[{deadline}]}=await sql`SELECT min(deadline) AS deadline FROM bo3_watch.deadlines WHERE meeting=${id}`.execute(tx);
      const lineups=[];
      const status=await save(tx,match,page,source,deadline,frame,release,lineups);
      slots.push({id,status,deadline:deadline?.toISOString()??null,...(lineups.length?{lineups}: {})});
    }
    const result=await sql`INSERT INTO bo3_watch.cycles(page_id,release_sha,slots)
      SELECT ${page.id},${release},${JSON.stringify(slots)}::jsonb WHERE (${latest})=${page.id}
        AND clock_timestamp()<${page.fetched_at}::timestamptz+interval '5 minutes' RETURNING page_id`.execute(tx);
    assert(result.rows.length,'page_superseded');
    return {status:'processed',page:page.id,scope:'first_page',slots};
  });
}
