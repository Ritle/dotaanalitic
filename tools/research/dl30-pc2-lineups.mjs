import assert from 'node:assert/strict';
import pg from 'pg';
import {sha} from './bo3-premier-details.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';

const format = 'shared-confirmed-lineups-v1';
const name = format+'-pc2.json';
const prefix = Buffer.from('{"format":"shared-research-report-v1","name":"'+name+'"');
const id = value => typeof value==='string' && /^[1-9]\d{0,18}$/.test(value);
const utcTimestamp = value => typeof value==='string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value) && Number.isFinite(Date.parse(value));

export function decodePublication(row, cutoff) {
  assert(evidenceMicros(row.publishedAt)<evidenceMicros(cutoff));
  assert.equal(sha(row.index),row.indexSha);
  const entry = JSON.parse(row.index);
  assert(entry.format==='shared-research-report-v1' && entry.reportFormat===format && entry.name===name);
  assert.equal(sha(row.body),entry.sha256);
  const snapshot = JSON.parse(row.body);
  assert(snapshot.format===format && snapshot.origin==='pc2' && Array.isArray(snapshot.lineups) && Array.isArray(snapshot.unavailable));
  return {...snapshot,sha256:entry.sha256,indexSha256:row.indexSha,publishedAt:row.publishedAt};
}

export async function readPc2Publication(cutoff) {
  if (!process.env.RESEARCH_DATABASE_URL) return null;
  const registry = new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL,connectionTimeoutMillis:5000,
    statement_timeout:10000,options:'-c default_transaction_read_only=on'});
  try {
    await registry.connect();
    const {rows:[entry]} = await registry.query(`SELECT body AS index,sha256 AS "indexSha",
      to_char(stored_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "publishedAt"
      FROM public.research_artifacts WHERE stored_at<$1::timestamptz AND
      CASE WHEN octet_length(body)<=4096 THEN substring(body FROM 1 FOR $2) END=$3
      ORDER BY stored_at DESC,sha256 LIMIT 1`,[cutoff,prefix.length,prefix]);
    if (!entry) return null;
    assert.equal(sha(entry.index),entry.indexSha);
    const digest = JSON.parse(entry.index).sha256;
    assert(typeof digest==='string' && /^[0-9a-f]{64}$/.test(digest));
    const {rows:[payload]} = await registry.query(`SELECT body FROM public.research_artifacts
      WHERE sha256=$1 AND stored_at<$2::timestamptz AND octet_length(body)<=16777216`,[digest,cutoff]);
    assert(payload);
    return decodePublication({...entry,...payload},cutoff);
  } finally { await registry.end(); }
}

export function needsReserve(side) {
  return side?.lineupReady===false && side.bindingId===null && side.rosterAvailable===true && id(side.rosterObservationId);
}

export function selectReserve(side, snapshot, local) {
  if (!needsReserve(side) || !snapshot || snapshot.unavailable.includes(side.providerTeamId)) return null;
  const candidates = snapshot.lineups.filter(team=>team?.providerTeamId===side.providerTeamId);
  if (candidates.length!==1 || local.length!==5) return null;
  const [team] = candidates;
  if (![team.bindingRevision,team.roleRevision].every(v=>Number.isSafeInteger(v) && v>0) ||
      [team.boundAt,team.rolesConfirmedAt].some(v=>!utcTimestamp(v) || evidenceMicros(v)>evidenceMicros(snapshot.publishedAt))) return null;
  if (!Array.isArray(team.players) || team.players.length!==5 ||
      !team.players.every(p=>p && id(p.accountId) && BigInt(p.accountId)<4294967295n && id(p.providerPlayerId) &&
        Number.isInteger(p.role) && p.role>=1 && p.role<=5) ||
      ['providerPlayerId','role','accountId'].some(key=>new Set(team.players.map(p=>p[key])).size!==5)) return null;
  const players = [];
  for (const p of team.players) {
    const row = local.find(r=>r.providerPlayerId===p.providerPlayerId && r.accountId===p.accountId);
    if (!row || row.conflict!==false || !id(row.playerId) || !id(row.teamId)) return null;
    players.push({accountId:p.accountId,playerId:row.playerId});
  }
  if (new Set(local.map(r=>r.teamId)).size!==1 || new Set(players.map(p=>p.playerId)).size!==5) return null;
  return {teamId:local[0].teamId,bindingId:null,selectedAt:snapshot.publishedAt,rosterObservationId:side.rosterObservationId,
    source:'shared-confirmed-lineups-v1-pc2',publicationSha256:snapshot.sha256,indexSha256:snapshot.indexSha256,
    bindingRevision:team.bindingRevision,roleRevision:team.roleRevision,boundAt:team.boundAt,players};
}

// Keep every member of the saved tournament entry, including unmatched players and substitutes.
export async function localRoster(db, side, stage, snapshot, cutoff) {
  const team = snapshot.lineups.find(t=>t?.providerTeamId===side.providerTeamId);
  if (!Array.isArray(team?.players)) return [];
  const {rows} = await db.query(`WITH members AS (
    SELECT member->>'providerPlayerId' AS pid FROM upcoming_source_observations s
    CROSS JOIN LATERAL jsonb_array_elements(s.snapshot_text::jsonb->'data') entry
    CROSS JOIN LATERAL jsonb_array_elements(entry->'players') member
    WHERE s.id=$1 AND s.cache_key=$2 AND s.recorded_at<$3 AND entry->>'providerTeamId'=$4
  ), local_fives AS (
    SELECT DISTINCT ON (b.provider_team_id) binding FROM expected_roster_catalogue_bindings b
    JOIN app_users u ON u.id=b.owner_user_id WHERE u.is_active AND u.account_role='owner' AND b.recorded_at<$3
    ORDER BY b.provider_team_id,b.revision DESC
  ) SELECT m.pid AS "providerPlayerId", supplied->>'accountId' AS "accountId", p.id::text AS "playerId",
    t.team_id::text AS "teamId", CASE WHEN link.account_id IS NOT NULL THEN link.account_id<>supplied->>'accountId'
    ELSE EXISTS (SELECT FROM local_fives CROSS JOIN LATERAL jsonb_array_elements(binding->'players') member
      WHERE member->>'providerPlayerId'=m.pid AND member->>'accountId'<>supplied->>'accountId') END AS conflict
    FROM members m LEFT JOIN jsonb_array_elements($5::jsonb) supplied ON supplied->>'providerPlayerId'=m.pid
    LEFT JOIN players p ON p.opendota_account_id::text=supplied->>'accountId' AND p.created_at<$3
    LEFT JOIN provider_team_catalogue t ON t.provider='pandascore' AND t.external_team_id=$4::bigint AND t.recorded_at<$3
    LEFT JOIN LATERAL (SELECT l.account_id FROM provider_player_links l JOIN app_users u ON u.id=l.owner_user_id
      WHERE u.is_active AND u.account_role='owner' AND l.provider='pandascore' AND l.external_player_id::text=m.pid
      AND l.recorded_at<$3 ORDER BY l.id DESC LIMIT 1) link ON true`,
    [side.rosterObservationId,'tournament:'+stage,cutoff,side.providerTeamId,JSON.stringify(team.players)]);
  return rows;
}
