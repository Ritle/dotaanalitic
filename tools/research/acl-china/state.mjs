import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {CompiledQuery} from '../../../packages/db/dist/index.js';

const sha=value=>createHash('sha256').update(value).digest('hex');
const rows=db=>async (statement,params=[]) => (await db.executeQuery(CompiledQuery.raw(statement,params))).rows;

// The ordering and SQL representations are part of the r4 baseline digest.
export async function baselineDigest(db,scope){
  const get=rows(db);
  const preserved={
    maps:await get(`SELECT m.id::text,m.series_id,m.map_number,m.started_at,m.duration_seconds,m.radiant_win,m.is_pro,m.ingest_state,
      m.league_id::text,m.radiant_team_id::text,m.dire_team_id::text,m.data_revision::text
      FROM matches m WHERE m.id::text=ANY($1::text[]) ORDER BY id`,[scope.preservedMaps]),
    slots:await get('SELECT match_id::text,player_slot,source_account_id::text,player_id::text,hero_id FROM match_players WHERE match_id::text=ANY($1::text[]) ORDER BY match_id,player_slot',[scope.preservedMaps]),
    receipts:await get('SELECT provider_match_id,provider,payload_sha256,context_sha256,status FROM provider_ingest_receipts WHERE provider_match_id=ANY($1::text[]) ORDER BY id',[scope.preservedMaps]),
  };
  const state={
    preservedSha256:sha(JSON.stringify(preserved)),
    migrations:await get('SELECT to_jsonb(m) AS migration FROM schema_migrations m ORDER BY to_jsonb(m)::text'),
    maps:await get('SELECT id::text,series_id,league_id::text,data_revision::text FROM matches WHERE id::text=ANY($1::text[]) ORDER BY id',[scope.maps]),
    slots:await get('SELECT match_id::text,player_slot,source_account_id::text,player_id::text,hero_id FROM match_players WHERE match_id::text=ANY($1::text[]) ORDER BY match_id,player_slot',[scope.maps]),
    receipts:await get('SELECT provider_match_id,provider,payload_sha256,context_sha256,status FROM provider_ingest_receipts WHERE provider_match_id=ANY($1::text[]) ORDER BY id',[scope.maps]),
    identities:await get('SELECT external_account_id,player_id::text,provider,link_status,evidence_sha256 FROM player_account_evidence WHERE external_account_id=ANY($1::text[]) ORDER BY id',[scope.accounts]),
    legacy:await get('SELECT external_account_id,player_id::text,provider,link_status,verified_at,evidence_ref FROM player_external_accounts WHERE external_account_id=ANY($1::text[]) ORDER BY id',[scope.accounts]),
    players:await get('SELECT id::text,opendota_account_id::text,steam64_id::text FROM players WHERE opendota_account_id::text=ANY($1::text[]) OR steam64_id::text=ANY($2::text[]) ORDER BY id',[scope.accounts,scope.steam64]),
    series:await get("SELECT id,provider,provider_series_id,team_a_id::text,team_b_id::text,league_id::text,best_of FROM series WHERE (provider='opendota' AND provider_series_id=ANY($1::text[])) OR (provider='pandascore' AND provider_series_id=ANY($2::text[])) ORDER BY id",[scope.series,scope.pandaScoreSeries]),
    teamIds:await get('SELECT id::text,opendota_team_id::text FROM teams WHERE opendota_team_id::text=ANY($1::text[]) ORDER BY id',[scope.teams]),
    league:await get('SELECT id::text,opendota_league_id::text,tier FROM leagues WHERE opendota_league_id::text=$1',[scope.league]),
    references:await get("SELECT DISTINCT ON (endpoint) endpoint,adapter_version,payload_sha256,fetched_at,source_payload FROM provider_reference_snapshots WHERE provider='opendota' AND endpoint IN ('/heroes','/leagues') ORDER BY endpoint,fetched_at DESC,id DESC"),
  };
  return sha(JSON.stringify(state));
}

export async function previewSeries(db,pkg,planSeries){
  const query=rows(db);
  const matchIds=[...pkg.groups.flatMap(group=>group.maps.map(m=>m.id)),...pkg.pandaIds];
  const seriesIds=pkg.groups.map(g=>g.nativeId);
  const maps=await query(`SELECT m.id::text, m.series_id AS "seriesId", s.provider, s.provider_series_id AS "nativeId",
    m.is_pro AS "isPro", m.ingest_state AS "ingestState", m.radiant_win AS "radiantWin", m.data_revision::text AS revision,
    (m.duration_seconds>0 AND m.started_at+make_interval(secs=>m.duration_seconds)<=clock_timestamp()) IS TRUE AS completed,
    m.duration_seconds::text AS duration, trim_scale(extract(epoch FROM m.started_at))::text AS "startedEpoch",
    a.opendota_team_id::text AS radiant,b.opendota_team_id::text AS dire,l.opendota_league_id::text AS league
    FROM matches m LEFT JOIN leagues l ON l.id=m.league_id LEFT JOIN teams a ON a.id=m.radiant_team_id LEFT JOIN teams b ON b.id=m.dire_team_id
    LEFT JOIN series s ON s.id=m.series_id
    WHERE m.id=ANY($1::bigint[]) OR l.opendota_league_id::text=$2 OR (s.provider='opendota' AND s.provider_series_id=ANY($3::text[]))
    ORDER BY m.id LIMIT 501`,[matchIds,pkg.league,seriesIds]);
  const bindings=await query(`SELECT s.id,s.provider_series_id AS "nativeId",s.best_of AS "bestOf",l.opendota_league_id::text AS league,
    ARRAY[a.opendota_team_id::text,b.opendota_team_id::text] AS teams
    FROM series s LEFT JOIN leagues l ON l.id=s.league_id LEFT JOIN teams a ON a.id=s.team_a_id LEFT JOIN teams b ON b.id=s.team_b_id
    WHERE s.provider='opendota' AND s.provider_series_id=ANY($1::text[]) ORDER BY s.id LIMIT 101`,[seriesIds]);
  const receipts=await query(`SELECT r.id::text,r.provider_match_id AS "mapId",r.canonical_match_id::text AS "canonicalId",
    m.series_id AS "linkedSeries", r.payload_sha256 AS sha256,r.status,
    to_char(r.fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "fetchedAt",
    r.fetched_at>clock_timestamp() AS "afterSnapshot",
    r.source_payload->>'match_id' AS "payloadId",r.source_payload->>'series_id' AS "nativeId",r.source_payload->>'series_type' AS "seriesType",
    r.source_payload->>'leagueid' AS league,r.source_payload->>'radiant_team_id' AS radiant,r.source_payload->>'dire_team_id' AS dire,
    r.source_payload->>'radiant_win' AS "radiantWin",r.source_payload->>'duration' AS duration,r.source_payload->>'start_time' AS "startedEpoch"
    FROM provider_ingest_receipts r LEFT JOIN matches m ON m.id=r.canonical_match_id WHERE r.provider='opendota' AND
    (r.provider_match_id=ANY($1::text[]) OR r.canonical_match_id=ANY($1::bigint[]) OR r.source_payload->>'series_id'=ANY($2::text[]))
    ORDER BY r.id LIMIT 5001`,[matchIds,seriesIds]);
  const observations=await query(`SELECT match_id::text AS "matchId",bool_or(review_state='conflict') AS conflict,
    array_agg(value#>>'{}' ORDER BY id) AS values,array_agg(id::text ORDER BY id) AS "proofIds"
    FROM match_field_observations WHERE match_id=ANY($1::bigint[]) AND field_name='context.series_id'
    AND context_sha256 IS NOT NULL AND nullif(btrim(evidence_ref),'') IS NOT NULL
    AND availability_class IN ('retrospective_fact','verified_asof') AND review_state IN ('accepted','conflict')
    AND fetched_at<=clock_timestamp() AND (known_at IS NULL OR known_at<=clock_timestamp())
    AND (event_at IS NULL OR event_at<=clock_timestamp()) GROUP BY match_id`,[matchIds]);
  const datasetRefs=await query(`SELECT match_id::text AS "matchId",count(*)::int AS n FROM training_dataset_maps
    WHERE match_id=ANY($1::bigint[]) GROUP BY match_id`,[matchIds]);
  assert(maps.length<=500&&bindings.length<=100&&receipts.length<=5000,'acl_preview_inventory_limit');
  return planSeries(pkg,{maps,bindings,receipts,observations,datasetRefs});
}
