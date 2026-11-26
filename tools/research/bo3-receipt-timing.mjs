import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import pg from 'pg';
import {evidenceMicros} from './bo3-rolling-core.mjs';

const studyFile = 'docs/evidence/s3-09-bo3-rolling-development.json';
const studyHash = 'c4db0ad833213b65e3c8c4b5d8e16e78628b54091e2387c7750ba600b2afbf02';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function pinned([file, sha]) {
  const bytes = await readFile(file);
  assert.equal(hash(bytes), sha, file);
  return JSON.parse(file.endsWith('.gz') ? gunzipSync(bytes) : bytes);
}
const max = values => values.reduce((a,b) => a > b ? a : b);
const min = values => values.reduce((a,b) => a < b ? a : b);
const byId = items => new Map(items.map(item => [item.id, item]));
const clocks = ['anyMapFetch', 'matchingLineups', 'mapOutcomesVerified', 'valveMembership', 'complete'];

// Keep all equally early starts and include a start exactly at completion as a missed deadline.
export function nextStart(group, targets, sharedTeam) {
  const later = targets.filter(t => t.edition === group.edition && t.id !== group.id &&
    t.start >= group.end && (!sharedTeam || t.teams.some(team => group.teams.includes(team))));
  if (!later.length) return null;
  const start = min(later.map(t => t.start));
  return {startUs:String(start), seriesIds:later.filter(t => t.start === start).map(t => t.id).sort()};
}

export function summarizeTiming(rows, deadline) {
  const withNext = rows.filter(r => r[deadline] !== null);
  const stages = {};
  for (const clock of clocks) {
    const observed = withNext.filter(r => r[clock] !== null);
    stages[clock] = {observed:observed.length, timely:observed.filter(r =>
      BigInt(r[clock]) < BigInt(r[deadline].startUs)).length};
  }
  const gaps = withNext.map(r => BigInt(r[deadline].startUs) - BigInt(r.endUs));
  return {groups:rows.length, withNext:withNext.length, stages,
    minGapUs:gaps.length ? String(min(gaps)) : null, maxGapUs:gaps.length ? String(max(gaps)) : null};
}

async function inputs() {
  const study = await pinned([studyFile,studyHash]);
  const [corpus, expanded, valve] = await Promise.all(['corpus','expanded','valve'].map(k => pinned(study.inputs[k])));
  const groups = new Map(corpus.plans.flatMap(p => p.groups).map(g => [g.providerSeriesId,g]));
  const inventory = new Map(expanded.source.candidates.map(m => [m.matchId,m]));
  const expectedMaps = new Map();
  for (const g of study.eligibleGroups) {
    for (const id of g.mapIds) {
      assert(!expectedMaps.has(id));
      const m = inventory.get(id);
      assert.equal(m.outcome.status,'verified');
      const ordered = players => players.toSorted((a,b) => a.playerSlot-b.playerSlot)
        .map(p => [p.playerSlot,p.sourceAccountId]);
      const players = ordered(m.players);
      assert.deepEqual(players,ordered(m.receiptPlayers));
      assert.deepEqual(players.map(p => p[0]),[0,1,2,3,4,128,129,130,131,132]);
      assert(players.every(p => /^[1-9]\d*$/.test(p[1])) && new Set(players.map(p => p[1])).size === 10);
      expectedMaps.set(id,m.outcome.sourceEvidence.payloadSha256);
    }
  }
  return {study,groups,inventory,valve,expectedMaps};
}

// Read only map IDs already exposed in development. For the journal retain aggregate dates only.
async function capture(expectedMaps) {
  assert(process.env.DATABASE_URL,'DATABASE_URL is required to capture local receipt times');
  const db = new pg.Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:6000});
  await db.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const maps = (await db.query(`
      SELECT e.id, e.sha,
        (extract(epoch FROM min(r.fetched_at))*1000000)::bigint::text AS "anyUs",
        (extract(epoch FROM min(r.fetched_at) FILTER (WHERE r.payload_sha256=e.sha
          AND r.status='accepted' AND r.canonical_match_id=e.id::bigint))*1000000)::bigint::text AS "matchingUs"
      FROM unnest($1::text[],$2::text[]) e(id,sha)
      LEFT JOIN provider_ingest_receipts r ON r.provider='opendota' AND r.provider_match_id=e.id
      GROUP BY e.id,e.sha ORDER BY e.id`, [[...expectedMaps.keys()],[...expectedMaps.values()]])).rows;
    const journal = (await db.query(`SELECT count(*)::int AS receipts,
      min(recorded_at) AS "firstRecordedAt", max(recorded_at) AS "lastRecordedAt" FROM journal_provider_result_receipts`)).rows[0];
    const {at} = (await db.query('SELECT transaction_timestamp() AS at')).rows[0];
    await db.query('COMMIT');
    return {format:'bo3-receipt-local-v1',studyHash,at,journal,maps};
  } finally { await db.end(); }
}

export function audit(data, local) {
  const {study,groups,inventory,valve,expectedMaps} = data;
  assert.equal(local.format,'bo3-receipt-local-v1');
  assert.equal(local.studyHash,studyHash);
  const observed = byId(local.maps);
  assert.equal(observed.size,expectedMaps.size);
  assert.equal(local.maps.length,expectedMaps.size);
  for (const [id,sha] of expectedMaps) {
    const r = observed.get(id);
    assert.equal(r?.sha,sha);
    if (r.matchingUs !== null) assert(r.anyUs !== null && BigInt(r.anyUs) <= BigInt(r.matchingUs));
  }
  const targets = study.rows.filter(r => r.conditional).map(r => {
    const g = groups.get(r.seriesId);
    assert.equal(g.bestOf,3);
    return {edition:r.edition,id:r.seriesId,teams:[g.teamAId,g.teamBId],
      start:min(g.maps.map(m => evidenceMicros(m.startedAt)))};
  });
  const rows = study.eligibleGroups.map(prior => {
    const id = prior.seriesKey.slice('opendota:'.length), g = groups.get(id);
    assert.deepEqual(g.mapIds.toSorted(),prior.mapIds.toSorted());
    const end = BigInt(prior.completedUs), group = {id,edition:prior.edition,end,teams:[g.teamAId,g.teamBId]};
    const valveUs = evidenceMicros(valve[prior.edition].fetchedAt);
    const maps = g.maps.map(m => {
      const frozen = inventory.get(m.id).outcome, db = observed.get(m.id);
      assert.equal(m.outcome.status,'verified');
      assert.equal(m.outcome.teamAWon,frozen.teamAWon);
      assert.equal(m.outcome.sourceEvidence.payloadSha256,db.sha);
      assert.equal(m.outcome.teamAId,frozen.teamAId);
      assert.equal(m.outcome.completedAt,frozen.completedAt);
      return {end:evidenceMicros(frozen.completedAt), any:db.anyUs, matching:db.matchingUs,
        fetched:evidenceMicros(frozen.sourceEvidence.receiptFetchedAt),
        verified:evidenceMicros(frozen.labelVerifiedAt), earlierCheck:evidenceMicros(m.outcome.labelVerifiedAt)};
    });
    assert.equal(max(maps.map(m => m.end)),end);
    assert.equal(max([end,valveUs,...maps.flatMap(m => [m.verified,m.fetched])]),BigInt(prior.confirmedUs));
    const whenAll = key => maps.some(m => m[key] === null) ? null : String(max(maps.map(m => BigInt(m[key]))));
    const matching = whenAll('matching'), verified = max(maps.map(m => min([m.verified,m.earlierCheck])));
    const complete = matching === null ? null : String(max([end,valveUs,BigInt(matching),verified]));
    return {edition:prior.edition,id,bestOf:g.bestOf,mapIds:prior.mapIds,endUs:String(end),
      anyMapFetch:whenAll('any'),matchingLineups:matching,mapOutcomesVerified:String(verified),
      valveMembership:String(valveUs),complete,next:nextStart(group,targets,false),nextShared:nextStart(group,targets,true)};
  });
  const groupStats = rs => ({next:summarizeTiming(rs,'next'), nextShared:summarizeTiming(rs,'nextShared')});
  return {format:'bo3-receipt-timing-v1', purpose:'development_operational_audit',studyHash,
    sourceHashes:Object.fromEntries(['corpus','expanded','valve'].map(k => [k,study.inputs[k][1]])),
    scheduled:study.rows.length,verifiedStarts:targets.length,latestStartUs:String(max(targets.map(t => t.start))),
    journal:local.journal, mapCount:expectedMaps.size, all:groupStats(rows),
    editions:Object.fromEntries(Object.keys(study.editions).map(e => [e,groupStats(rows.filter(g => g.edition === e))])),rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode,snapshot,output] = process.argv.slice(2);
  assert(snapshot && (mode === 'capture' && !output || mode === 'replay' && output),'capture <new snapshot> | replay <snapshot> <new report>');
  const data = await inputs();
  if (mode === 'capture') {
    await writeFile(snapshot,JSON.stringify(await capture(data.expectedMaps),null,2)+'\n',{flag:'wx'});
  } else {
    const bytes = await readFile(snapshot);
    const report = {...audit(data,JSON.parse(bytes)),localSnapshotSha256:hash(bytes)};
    await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    console.log({scheduled:report.scheduled,verifiedStarts:report.verifiedStarts,maps:report.mapCount,all:report.all});
  }
}
