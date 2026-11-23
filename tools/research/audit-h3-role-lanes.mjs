import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {estimateLaneRoles} from '../../packages/db/dist/role-suggestions.js';

const targetsPath = 'docs/evidence/s3-04-h3-pair-coverage.json';
const targetsSha = 'fb8251946eab6d38a7853f85829b82afd8207f87fba9b4488e8edc4d3be84a6d';
const heroesPath = '.tools/s304-dataset-capture-final.json';
const heroesSha = '40cf8e60752f0b7fd7dd304d1b4a1ebd04e85b2be2ff894d57daf89e2fc2d1d2';
const metaPath = '.tools/s304-r2-metadata-r1.json';
const metaSha = '24bd5a3261e755527e1111f9c9a32fe8b69676e6948551c7075e2eb5788a3ce7';
const sourcePath = '.tools/h3-role-lane-sources-r1.json';
const reportPath = 'docs/evidence/s3-04-h3-role-lane-coverage.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', {flag: 'wx'});
function pinned(path, sha) {
  const bytes = readFileSync(path);
  assert.equal(hash(bytes), sha, path);
  return JSON.parse(bytes);
}
const slots = [0,1,2,3,4,128,129,130,131,132];
const ordered = players => [...players].sort((a,b) => a.player_slot - b.player_slot);
function uniqueTen(values) { assert.equal(new Set(values).size, 10); }
export function bindSlots(draft, receipt) {
  const original = ordered(draft.receiptPlayers), current = ordered(receipt), canonical = ordered(draft.players);
  for (const rows of [original,current,canonical]) assert.deepEqual(rows.map(p => p.player_slot),slots);
  for (const values of [original.map(p => p.account_id), original.map(p => p.hero_id)]) {
    assert(values.every(v => Number.isSafeInteger(v) && v > 0));
    uniqueTen(values);
  }
  assert(canonical.every(p => /^[1-9]\d*$/.test(p.player_id)));
  uniqueTen(canonical.map(p => p.player_id));
  return current.map((p,i) => {
    assert.equal(p.account_id,original[i].account_id);
    assert.equal(p.hero_id,original[i].hero_id);
    assert.equal(p.hero_id,canonical[i].hero_id);
    return {slot:p.player_slot, playerId:canonical[i].player_id, accountId:String(p.account_id), heroId:p.hero_id};
  });
}

const historical = '.tools/v1-historical-collection-20261106/store/records';
const retest = '.tools/v1-retest-collection-20261106';
function lookupRaw(mid, digest, attempts) {
  const paths = [`${historical}/map-${mid}.json`, `${retest}/cache/map-${mid}.json`,
    `${retest}/store/cached/map-${mid}.json`, ...(attempts.get(mid) ?? [])];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const data = JSON.parse(readFileSync(path,'utf8'));
    const obs = data.record?.observation ?? data.observation ?? data;
    if (obs.source?.payloadSha256 !== digest) continue;
    assert.equal(obs.source.provider,'opendota');
    assert.equal(obs.source.endpoint,'/matches/' + mid);
    assert.equal(hash(obs.rawBody),digest);
    const raw = JSON.parse(obs.rawBody);
    assert.equal(String(raw.match_id),mid);
    return {path,players:ordered(raw.players)};
  }
  return null;
}
export function minute10(p) {
  if (!Array.isArray(p.times) || !Array.isArray(p.gold_t) || !Array.isArray(p.xp_t) ||
      p.times.length !== p.gold_t.length || p.times.length !== p.xp_t.length) return false;
  const i = p.times.indexOf(600);
  return i >= 0 && p.times.lastIndexOf(600) === i &&
    [p.gold_t[i],p.xp_t[i]].every(x => Number.isSafeInteger(x) && x >= 0);
}

async function capture(targets) {
  const ids = targets.map(t => t.matchId);
  const drafts = new Map(pinned(heroesPath,heroesSha).heroes.map(h => [h.matchId,h]));
  const db = new pg.Client({connectionString:process.env.DATABASE_URL});
  assert(['localhost','127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname));
  let receipts, evidence;
  await db.connect();
  try {
    await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    receipts = (await db.query(`SELECT m.id::text AS mid, m.data_revision::text AS revision,
      r.id::text AS receipt, r.payload_sha256 AS sha, r.fetched_at, m.started_at,
      r.source_payload->>'match_id' AS source_mid, r.source_payload->'players' AS players
      FROM unnest($1::bigint[],$2::bigint[]) w(mid,rid) JOIN matches m ON m.id=w.mid
      JOIN provider_ingest_receipts r ON r.id=w.rid AND r.canonical_match_id=m.id
      WHERE m.is_pro IS TRUE AND r.provider='opendota' ORDER BY m.id`,
      [ids,ids.map(mid => drafts.get(mid).receiptId)])).rows;
    evidence = (await db.query(`SELECT
      (SELECT count(*)::int FROM player_role_observations WHERE observed_for_match_id=ANY($1::bigint[])) AS "roleObservations",
      (SELECT count(*)::int FROM match_field_observations WHERE match_id=ANY($1::bigint[]) AND field_name='roles') AS "roleFacts",
      (SELECT count(*)::int FROM owner_draft_native_bindings WHERE requested_match_id=ANY($1::bigint[]) AND status='verified') AS "boundOwnerDrafts",
      (SELECT count(inferred_role_pos)::int FROM match_players WHERE match_id=ANY($1::bigint[])) AS "storedInferredSlots",
      (SELECT count(DISTINCT m.id)::int FROM matches m JOIN owner_lineup_templates o ON
        o.team_id IN (m.radiant_team_id,m.dire_team_id) AND o.confirmed_at < m.started_at
        WHERE m.id=ANY($1::bigint[])) AS "mapsWithEarlierTeamTemplate",
      (SELECT count(DISTINCT m.id)::int FROM matches m JOIN match_players p ON p.match_id=m.id
        JOIN team_roster_periods rp ON rp.player_id=p.player_id AND rp.team_id=p.team_id
        WHERE m.id=ANY($1::bigint[]) AND rp.verified AND rp.role_pos IS NOT NULL
          AND rp.known_at < m.started_at AND rp.observed_at < m.started_at
          AND (rp.valid_from IS NULL OR rp.valid_from<=m.started_at)
          AND (rp.valid_to IS NULL OR m.started_at<rp.valid_to)) AS "mapsWithEarlierRosterRole"`,[ids])).rows[0];
    await db.query('COMMIT');
  } finally { await db.end(); }
  assert.deepEqual(receipts.map(r => r.mid).sort(), [...ids].sort());
  const attempts = new Map();
  for (const file of readdirSync(retest+'/store/outcomes').sort()) {
    const mid = /^map-(\d+)\.\d+\.json$/.exec(file)?.[1];
    if (!mid) continue;
    if (!attempts.has(mid)) attempts.set(mid,[]);
    attempts.get(mid).push(retest+'/store/outcomes/'+file);
  }
  const maps = receipts.map(r => {
    const d = drafts.get(r.mid);
    assert(r.mid === r.source_mid && r.revision === d.dataRevision && r.sha === d.sourceSha256 && r.receipt === d.receiptId);
    const players = ordered(r.players), ids = bindSlots(d,players);
    const raw = lookupRaw(r.mid,r.sha,attempts);
    if (raw) bindSlots(d,raw.players);
    const members = ids.map((p,i) => {
      const dbp = players[i], full = raw?.players[i];
      if (full && dbp.lane_role != null) assert.equal(full.lane_role,dbp.lane_role);
      if (full && dbp.gold_per_min != null) assert.equal(full.gold_per_min,dbp.gold_per_min);
      const src = full ?? dbp;
      return {...p, laneRole:src.lane_role ?? null, gpm:src.gold_per_min ?? null,
        physicalLane:src.lane ?? null, estimated:src.position_est ?? null, minute10:minute10(src)};
    });
    return {matchId:r.mid, receiptId:r.receipt, sha:r.sha, fetchedAt:r.fetched_at.toISOString(),
      startedAt:r.started_at.toISOString(), rawPath:raw?.path ?? null, members};
  });
  return {format:'h3-role-lane-sources-v1', capturedAt:new Date().toISOString(), targetsSha, heroesSha, evidence, maps};
}

export function summarizeMap(m) {
  const members = m.members;
  assert.deepEqual(members.map(p => p.slot),slots);
  for (const key of ['playerId','accountId','heroId']) uniqueTen(members.map(p => p[key]));
  assert(members.every(p => /^[1-9]\d*$/.test(p.playerId) && /^[1-9]\d*$/.test(p.accountId) &&
    Number.isSafeInteger(p.heroId) && p.heroId>0));
  const perSide = key => [members.slice(0,5),members.slice(5)].every(side =>
    side.every(p => Number.isInteger(p[key]) && p[key]>=1 && p[key]<=5) &&
    new Set(side.map(p => p[key])).size===5);
  const laneRows = members.map(p => ({playerSlot:p.slot, accountId:p.accountId,laneRole:p.laneRole,gpm:p.gpm}));
  const inferred = new Map([...estimateLaneRoles(laneRows,0), ...estimateLaneRoles(laneRows,128)]);
  const recognizable = (value, max) => Number.isInteger(value) && value >= 1 && value <= max;
  return {identity:members.length===10, raw:m.rawPath !== null,
    lanes:members.every(p => recognizable(p.laneRole,4)),
    physicalLanes:members.every(p => recognizable(p.physicalLane,3)),
    uniqueMidEachSide:[members.slice(0,5),members.slice(5)].every(side => side.filter(p => p.laneRole===2).length===1)
      && members.every(p => recognizable(p.laneRole,4)),
    providerPositions:perSide('estimated'), laneGpmPositions:inferred.size===10,
    goldXpAt10:members.every(p => p.minute10)};
}

function review(source,sourceSha,targets) {
  assert(source.format==='h3-role-lane-sources-v1' && source.heroesSha===heroesSha && source.targetsSha===targetsSha);
  // These counters guard a negative result scoped to the frozen cohort. Any new evidence needs its own timing/identity review.
  assert.deepEqual(source.evidence,{roleObservations:0,roleFacts:0,boundOwnerDrafts:0,storedInferredSlots:0,
    mapsWithEarlierTeamTemplate:0,mapsWithEarlierRosterRole:0});
  const groups = new Map(), metadata = pinned(metaPath,metaSha);
  const starts = new Map(metadata.map(m => [m.matchId,m.startedAt]));
  for (const m of metadata) {
    if (!m.seriesProvider || !m.sourceSeriesId) continue;
    const key = JSON.stringify([m.seriesProvider,m.sourceSeriesId]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(m.matchId);
  }
  const byId = new Map(source.maps.map(m => [m.matchId,m]));
  assert.deepEqual(source.maps.map(m => m.matchId).sort(), targets.map(t => t.matchId).sort());
  const rows = targets.map(t => {
    assert(groups.get(t.seriesKey)?.includes(t.matchId));
    const m = byId.get(t.matchId);
    assert.equal(Date.parse(m.startedAt),Date.parse(starts.get(t.matchId)));
    assert(Date.parse(m.fetchedAt) > Date.parse(m.startedAt));
    return {...summarizeMap(m), assignedByDraft:false, id:t.matchId, window:t.window};
  });
  function coverage(selected) {
    const result = {};
    for (const key of ['identity','raw','lanes','physicalLanes','uniqueMidEachSide','providerPositions','laneGpmPositions','goldXpAt10','assignedByDraft']) {
      const ids = new Set(selected.filter(r => r[key]).map(r => r.id));
      const whole = [...groups.values()].filter(group => group.every(id => ids.has(id)));
      result[key] = {maps:ids.size, wholeKnownSeries:whole.length, mapsInWholeSeries:whole.reduce((n,s)=>n+s.length,0)};
    }
    return result;
  }
  return {format:'h3-role-lane-coverage-v1',scope:'exposed_development_only', targetsSha,metaSha,heroesSha,
    sourceSha, evidence:source.evidence, total:coverage(rows),
    partitions:Object.fromEntries([...new Set(rows.map(r => r.window))].map(w => [w,coverage(rows.filter(r => r.window===w))]))};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const targets = pinned(targetsPath,targetsSha);
  assert.equal(targets.scope,'exposed_development_only');
  const mode = process.argv[2];
  if (mode==='capture') write(sourcePath,await capture(targets.rows));
  else {
    assert(['write','verify'].includes(mode));
    const bytes = readFileSync(sourcePath);
    const report = review(JSON.parse(bytes),hash(bytes),targets.rows);
    if (mode==='write') write(reportPath,report);
    else assert.deepEqual(report,JSON.parse(readFileSync(reportPath)));
    console.log(JSON.stringify(report.total));
  }
}
