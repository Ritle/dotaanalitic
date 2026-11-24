import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {beforePatch, countWhole, indexDraft} from './audit-h3-pair-history.mts';

const inputs = {
  history: ['.tools/s3-04-h3-pair-history.json','afb07045ac57e8f9178d08b9be0dcfa8add182592c03b975cdbfed50d659360d'],
  meta: ['.tools/s304-r2-metadata-r1.json','24bd5a3261e755527e1111f9c9a32fe8b69676e6948551c7075e2eb5788a3ce7'],
  targets: ['docs/evidence/s3-04-h3-pair-coverage.json','fb8251946eab6d38a7853f85829b82afd8207f87fba9b4488e8edc4d3be84a6d'],
} as const;
const capturePath = 'docs/evidence/s3-04-h3-event-patch-capture.json';
const reportPath = 'docs/evidence/s3-04-h3-event-patch-coverage.json';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function pinned<T>([path, digest]: readonly [string,string]): T {
  const bytes = readFileSync(path);
  assert.equal(hash(bytes), digest, path);
  return JSON.parse(bytes.toString('utf8'));
}
type Draft = Parameters<typeof indexDraft>[0];
export type Meta = {matchId: string; leagueId: string; seriesProvider: string | null; sourceSeriesId: string | null};
type Target = {matchId: string; seriesKey: string; window: string};
type League = {leagueId: string; providerLeagueId: string | null; name: string; maps: number; withPatch: number};
type Snapshot = {format: string; capturedAt: string; historySha256: string; leagues: League[]};
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value,null,2)+'\n', {flag:'wx'});

async function capture(maps: Draft[], metadata: Meta[]) {
  const byId = new Map(metadata.map(m => [m.matchId,m]));
  const url = new URL(process.env.DATABASE_URL!);
  assert(['localhost','127.0.0.1'].includes(url.hostname));
  const db = new pg.Client({connectionString:url.href});
  await db.connect();
  try {
    await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await db.query<League>(`SELECT l.id::text AS "leagueId", l.opendota_league_id::text AS "providerLeagueId",
      l.name, count(*)::int AS maps, count(m.patch_id)::int AS "withPatch"
      FROM unnest($1::bigint[],$2::bigint[]) wanted(mid,lid)
      JOIN matches m ON m.id=wanted.mid AND m.league_id=wanted.lid AND m.is_pro IS TRUE
      JOIN leagues l ON l.id=wanted.lid GROUP BY l.id ORDER BY l.id`,
      [maps.map(m => m.matchId), maps.map(m => byId.get(m.matchId)!.leagueId)]);
    const capturedAt = (await db.query('SELECT transaction_timestamp() AS at')).rows[0].at.toISOString();
    assert.equal(result.rows.reduce((n,e) => n+e.maps,0),maps.length,'Live map identity or league changed');
    await db.query('COMMIT');
    save(capturePath, {format:'h3-event-patch-capture-v1', capturedAt, historySha256:inputs.history[1], leagues:result.rows});
  } finally { await db.end(); }
}

const both = (n: ReturnType<typeof beforePatch>) => n.allyA > 0 && n.allyB > 0 && n.enemy > 0;
export function analyzeEventWindow(maps: Draft[], targets: Target[], groups: Map<string,Set<string>>, window: string) {
  const byId = new Map(maps.map(m => [m.matchId,m]));
  const history = maps.map(indexDraft);
  const supported = new Set<string>();
  const singleWitnesses = new Map<string,Set<string>>();
  for (const t of targets) {
    const m = byId.get(t.matchId);
    assert(m && m.seriesId && t.seriesKey === JSON.stringify(['opendota',m.seriesId]));
    const side = (dire: boolean) => m.players.filter(p => (p.slot >= 128) === dire).map(p => p.heroId);
    const args = [m.matchId,m.seriesId,BigInt(m.startedAtUs),side(false),side(true)] as const;
    if (!both(beforePatch(history,...args))) continue;
    supported.add(t.matchId);
    singleWitnesses.set(t.matchId,new Set(history.filter(h => both(beforePatch([h],...args))).map(h => h.mid)));
  }
  const windowIds = new Set(targets.filter(t => t.window === window).map(t => t.matchId));
  const chronological = (a: string,b: string) => {
    const time = BigInt(byId.get(a)!.startedAtUs) - BigInt(byId.get(b)!.startedAtUs);
    return Math.sign(Number(time || (BigInt(a)-BigInt(b))));
  };
  const pilots = [];
  for (const [seriesKey,members] of groups) {
    if (members.size < 2 || ![...members].every(id => windowIds.has(id) && supported.has(id))) continue;
    const ids = [...members].sort(chronological);
    const common = [...singleWitnesses.get(ids[0]!)!].filter(id => ids.every(mid => singleWitnesses.get(mid)!.has(id)));
    if (common.length) pilots.push({seriesKey, targetMatchIds:ids, earlierMatchId:common.sort(chronological).at(-1)!});
  }
  pilots.sort((a,b) => chronological(a.targetMatchIds[0]!,b.targetMatchIds[0]!));
  return {pilots,targets:countWhole(new Set(targets.map(t => t.matchId)),groups),
    sameEventPairsBeforePatch:countWhole(supported,groups)};
}

function analyzeEvent(maps: Draft[], targets: Target[], groups: Map<string,Set<string>>) {
  const {pilots,...counts} = analyzeEventWindow(maps,targets,groups,'train');
  return {pilots,coverage:{...counts,trainingSeriesWithCommonWitness:pilots.length,firstTrainingPilot:pilots[0] ?? null}};
}

export function eventCoverage(maps: Draft[], targets: Target[], groups: Map<string,Set<string>>) {
  return analyzeEvent(maps,targets,groups).coverage;
}

export function observedSeries(meta: Meta[]) {
  const groups = new Map<string,Set<string>>();
  for (const m of meta) {
    if (!m.seriesProvider || !m.sourceSeriesId) continue;
    const key = JSON.stringify([m.seriesProvider,m.sourceSeriesId]);
    if (!groups.has(key)) groups.set(key,new Set());
    groups.get(key)!.add(m.matchId);
  }
  return groups;
}

async function main(mode: string) {
  const history = pinned<{maps:Draft[]; syntheticOnly:boolean}>(inputs.history);
  const meta = pinned<Meta[]>(inputs.meta);
  assert.equal(history.syntheticOnly,false);
  if (mode === 'capture') return capture(history.maps,meta);
  assert(mode === 'write' || mode === 'verify' || mode === 'pilots');
  const source = pinned<{scope:string;rows:Target[]}>(inputs.targets);
  assert.equal(source.scope,'exposed_development_only');
  const bytes = readFileSync(capturePath), snapshot: Snapshot = JSON.parse(bytes.toString('utf8'));
  assert.equal(snapshot.format,'h3-event-patch-capture-v1');
  assert.equal(snapshot.historySha256,inputs.history[1]);
  const leagues = new Map(meta.map(m => [m.matchId,m.leagueId]));
  const groups = observedSeries(meta);
  assert.equal(new Set(snapshot.leagues.map(l => l.leagueId)).size,snapshot.leagues.length);
  let requestedPilots: ReturnType<typeof analyzeEvent>['pilots'] | undefined;
  const events = snapshot.leagues.map(l => {
    const maps = history.maps.filter(m => leagues.get(m.matchId) === l.leagueId);
    assert.equal(maps.length,l.maps);
    assert(l.withPatch === 0 && maps.every(m => m.canonicalPatchId === null),
      'New patch assignments require map-level provenance review');
    const {pilots,coverage} = analyzeEvent(maps,source.rows.filter(t => leagues.get(t.matchId) === l.leagueId),groups);
    if (mode === 'pilots' && l.providerLeagueId === process.argv[3]) requestedPilots = pilots;
    return {...l,...coverage};
  });
  assert.equal(events.reduce((n,l) => n+l.maps,0),history.maps.length);
  assert.equal(events.reduce((n,l) => n+l.targets.maps,0),source.rows.length);
  const report = {format:'h3-event-patch-coverage-v1', scope:source.scope,inputs,
    captureSha256:hash(bytes),capturedAt:snapshot.capturedAt,seriesBasis:'all_observed_members_in_frozen_metadata',
    lookbackDays:90, verifiedTargetAndPairMaps:0, verifiedWholeObservedSeries:0,events};
  if (mode === 'write') save(reportPath,report);
  else assert.deepEqual(report,JSON.parse(readFileSync(reportPath,'utf8')));
  if (mode === 'pilots') {
    assert(requestedPilots,'Unknown provider league ID');
    console.log(JSON.stringify(requestedPilots));
    return;
  }
  console.log(JSON.stringify({events:events.length,targets:source.rows.length,verified:report.verifiedTargetAndPairMaps}));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]!);
