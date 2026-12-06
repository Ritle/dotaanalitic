import assert from 'node:assert/strict';
import pg from 'pg';
import {feedHistoryRevision,readPinnedHistory} from './dl30-shared-history.mjs';
import {ScheduleCacheDataSchema,scheduleFreshnessReason,schedulePageEndpoint} from '../../packages/contracts/dist/index.js';
import {sha} from './research-inputs.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {attachHistory,resolveScheduleLineups,selectMeeting} from './prepare-dl30-upcoming-bo3.mjs';
import {collectFeedScores} from './dl30-feed-scores.mjs';

const utc=expression=>`to_char(${expression} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const lastPage='SELECT id FROM schedule_feed.pages ORDER BY fetched_at DESC LIMIT 1';

export function eligibleFeedMeetings(page,cutoff){
  if(!page)return {reason:'SCHEDULE_MISSING',meetings:[]};
  assert.equal(sha(page.snapshot_text),page.snapshot_sha256,'schedule receipt digest');
  const {data,source}=ScheduleCacheDataSchema.parse(JSON.parse(page.snapshot_text));
  assert.equal(source.endpoint,schedulePageEndpoint(1));
  const reason=scheduleFreshnessReason(source.fetchedAt,cutoff);
  if(reason)return {reason,meetings:[]};
  assert(evidenceMicros(source.fetchedAt)<=evidenceMicros(page.recordedAt) &&
    evidenceMicros(page.recordedAt)<=evidenceMicros(cutoff),'schedule chronology');
  const meetings=data.filter(m=>selectMeeting([m],cutoff).pairedCount===1);
  assert.equal(new Set(meetings.map(m=>m.providerMatchId)).size,meetings.length,'duplicate series');
  return {source,meetings};
}

// Same owner, tournament entry and verified account checks as the local readiness observation.
// One repeatable-read snapshot binds the catalogue revision and the actual identities used.
async function currentSides(db,meeting,cutoff){
  const teams=meeting.opponents.map(o=>o.providerTeamId);
  const {rows}=await db.query(`WITH roster AS (
    SELECT id,snapshot_text::jsonb AS snapshot FROM public.upcoming_source_observations
    WHERE cache_key=$1 AND recorded_at<$2 ORDER BY recorded_at DESC,id DESC LIMIT 1
  ) SELECT team AS "providerTeamId",r.id::text AS "rosterObservationId",
    coalesce(jsonb_array_length(entry->'players')>0,false) AS "rosterAvailable",
    b.id::text AS "bindingId",eligible.n=5 AS "lineupReady"
    FROM unnest($3::text[]) team LEFT JOIN roster r ON true
    LEFT JOIN LATERAL (SELECT entry FROM jsonb_array_elements(r.snapshot->'data') entry
      WHERE entry->>'providerTeamId'=team) roster_team ON true
    LEFT JOIN LATERAL (SELECT b.id,b.binding FROM public.expected_roster_catalogue_bindings b
      JOIN public.app_users u ON u.id=b.owner_user_id WHERE u.is_active AND u.account_role='owner'
        AND b.provider_team_id=team::bigint AND b.recorded_at<$2 ORDER BY b.revision DESC,b.id DESC LIMIT 1) b ON true
    CROSS JOIN LATERAL (SELECT least(count(DISTINCT member->>'accountId'),count(DISTINCT member->>'providerPlayerId')) AS n
      FROM jsonb_array_elements(b.binding->'players') member
      JOIN public.players p ON p.id::text=member->>'playerId' AND p.opendota_account_id::text=member->>'accountId' AND p.created_at<$2
      WHERE b.binding->'usable'='true'::jsonb AND jsonb_array_length(b.binding->'players')=5
        AND member->>'identityStatus'='verified' AND EXISTS (SELECT FROM jsonb_array_elements(entry->'players') declared
          WHERE declared->>'providerPlayerId'=member->>'providerPlayerId')) eligible`,
    ['tournament:'+meeting.tournament.providerTournamentId,cutoff,teams]);
  return rows;
}

export async function collectFeedInputs(db,loadHistory,readReserve){
  const {rows:[page]}=await db.query(`SELECT id::text,snapshot_text,snapshot_sha256,${utc('recorded_at')} AS "recordedAt",
    ${utc('clock_timestamp()')} AS checked FROM schedule_feed.pages WHERE id=(${lastPage})`);
  const {source,meetings,reason}=eligibleFeedMeetings(page,page?.checked);
  const result={pageId:page?.id??null,reason:reason??null,pairs:meetings.length,saved:0,existing:0,expired:0,failed:[]};
  let history;
  for(const meeting of meetings){
    const teams=meeting.opponents.map(o=>o.providerTeamId).sort((a,b)=>a.length-b.length||a.localeCompare(b));
    const keys=[meeting.providerMatchId,...teams];
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      let outcome;
      // The first SELECT acquires the MVCC snapshot. Sample cutoff after that,
      // since another sync can commit between BEGIN and this statement.
      const {rows:[state]}=await db.query(`SELECT ${utc('clock_timestamp()')} AS cutoff,(${lastPage})::text AS latest,
        (SELECT revision::text FROM operations_sync.receipts AS receipt ORDER BY receipt.revision DESC LIMIT 1) AS revision,
        EXISTS(SELECT FROM schedule_feed.bo3_inputs WHERE (meeting_id,team_low,team_high)=($1,$2,$3)) AS saved`,keys);
      if(state.saved)outcome='existing';
      else if(state.latest!==page.id || scheduleFreshnessReason(source.fetchedAt,state.cutoff) ||
        evidenceMicros(state.cutoff)>=evidenceMicros(meeting.scheduledAt))outcome='expired';
      else {
        assert(state.revision,'missing operational revision');
        const report={format:'dl30-feed-bo3-input-v1',forecastIssued:false,meeting,inputCutoff:state.cutoff,
          operationalRevision:state.revision,page:{source:'schedule_feed.pages',id:page.id,sha256:page.snapshot_sha256,
            fetchedAt:source.fetchedAt,recordedAt:page.recordedAt}};
        const sides=await currentSides(db,meeting,state.cutoff);
        const resolved=await resolveScheduleLineups(db,report,sides,state.cutoff,readReserve);
        assert.notEqual(resolved.reserveStatus,'registry_read_failed','reserve unavailable');
        const input=await attachHistory(resolved,()=>history??=loadHistory(),feedHistoryRevision);
        const body=JSON.stringify(input);
        const inserted=await db.query(`WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS t)
          INSERT INTO schedule_feed.bo3_inputs(meeting_id,team_low,team_high,page_id,revision,cutoff,scheduled_at,prepared_at,body,sha256)
          SELECT $1,$2,$3,$4,$5,$6,$7,t,$8,$9 FROM stamp WHERE t<$7::timestamptz AND t<$10::timestamptz+interval '5 minutes'
          ON CONFLICT DO NOTHING RETURNING meeting_id`,[...keys,page.id,state.revision,state.cutoff,meeting.scheduledAt,body,sha(body),source.fetchedAt]);
        outcome=inserted.rowCount?'saved':'expired';
      }
      await db.query('COMMIT');
      result[outcome]++;
    }catch(error){
      await db.query('ROLLBACK');
      if(error.code==='40001')result.failed.push({meetingId:keys[0],reason:'concurrent_change'});
      else result.failed.push({meetingId:keys[0],reason:'preparation_failed',code:/^[0-9A-Z]{5}$/.test(error.code)?error.code:null});
      history=undefined;
    }
  }
  return result;
}

export async function checkFeedHistory(registryUrl){
  const {history,frozenAt}=await readPinnedHistory(registryUrl,feedHistoryRevision);
  return {artifactSha256:feedHistoryRevision.artifactSha256,maps:history.maps.length,frozenAt};
}

export async function runFeedInputs(registryUrl){
  const url=new URL(registryUrl);
  assert.equal(url.pathname,'/dota_registry');
  url.pathname='/dota_operations_stage';
  const db=new pg.Client({connectionString:url.href,connectionTimeoutMillis:5000,statement_timeout:20000});
  try{
    await db.connect();
    const {rows:[lock]}=await db.query('SELECT pg_try_advisory_lock(304091,2) AS held');
    if(!lock.held)return {reason:'already_running'};
    const inputs=await collectFeedInputs(db,()=>readPinnedHistory(registryUrl,feedHistoryRevision));
    return {...inputs,researchScores:await collectFeedScores(db)};
  }finally{await db.end();}
}
