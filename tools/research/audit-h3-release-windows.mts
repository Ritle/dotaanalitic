import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {beforePatch, countWhole, indexDraft} from './audit-h3-pair-history.mts';

type Draft = Parameters<typeof indexDraft>[0];
type Commit = {at: string; sha: string; message: string; steamBuildId: number | null; steamInf?: string};
type Receipt = {label: string; appId: number; patchMention: string | null; releaseSteamBuildId: number;
  url: string; publishedAt: string; chronology?: Commit[]};
type Meta = {matchId: string; sourceSeriesId: string | null; seriesProvider: string | null};
type Target = {matchId: string; window: string; seriesKey: string};
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const inputs = {
  sources: ['.tools/h3-official-release-window-sources.json','d651be421631ef72740a2799df854e81270b317286f0c8efa58868e6e45ebbb0'],
  history: ['.tools/s3-04-h3-pair-history.json','afb07045ac57e8f9178d08b9be0dcfa8add182592c03b975cdbfed50d659360d'],
  metadata: ['.tools/s304-r2-metadata-r1.json','24bd5a3261e755527e1111f9c9a32fe8b69676e6948551c7075e2eb5788a3ce7'],
  targets: ['docs/evidence/s3-04-h3-pair-coverage.json','fb8251946eab6d38a7853f85829b82afd8207f87fba9b4488e8edc4d3be84a6d'],
} as const;
function read<T>([path, digest]: readonly [string,string]): T {
  assert.equal(sha(path), digest, path);
  return JSON.parse(readFileSync(path, 'utf8'));
}
const micros = (stamp: string) => BigInt(Date.parse(stamp)) * 1000n;

export function bounds(r: Receipt) {
  assert.equal(r.appId, 570);
  if (!r.releaseSteamBuildId) return null;
  assert.equal(r.patchMention, r.label);
  const commits = r.chronology!;
  const matches = commits.filter(c => c.steamBuildId === r.releaseSteamBuildId);
  assert.equal(matches.length, 1, 'Ambiguous release build');
  const release = matches[0]!, next = commits[commits.indexOf(release) + 1];
  assert(next && release.at < next.at && next.steamBuildId && next.steamBuildId !== release.steamBuildId);
  for (const commit of [release, next]) {
    const fields = Object.fromEntries(commit.steamInf!.trim().split(/\r?\n/).map(line => line.split('=')));
    assert.equal(fields.appID, '570');
    assert.equal(fields.ServerVersion, commit.message);
    assert.equal(fields.ClientVersion, commit.message);
  }
  assert.notEqual(release.message, next.message);
  return {from: release.at, until: next.at, serverVersion: release.message, nextServerVersion: next.message,
    releaseRevision: release.sha, nextRevision: next.sha};
}

export function inWindow(start: string, window: {from: string; until: string}) {
  return BigInt(start) >= micros(window.from) && BigInt(start) < micros(window.until);
}

function review() {
  const sources = read<{labels: string[]; receipts: Receipt[]}>(inputs.sources);
  const history = read<{maps: Draft[]; syntheticOnly: boolean}>(inputs.history);
  const targets = read<{rows: Target[]; scope: string}>(inputs.targets);
  const metadata = read<Meta[]>(inputs.metadata);
  assert.equal(history.syntheticOnly, false);
  assert.equal(targets.scope, 'exposed_development_only');
  assert.deepEqual(sources.receipts.map(r => r.label), sources.labels);
  assert.equal(new Set(sources.labels).size, sources.labels.length);
  const targetById = new Map(targets.rows.map(row => [row.matchId, row]));
  const groups = new Map<string, Set<string>>();
  for (const m of metadata) {
    if (!m.seriesProvider || !m.sourceSeriesId) continue;
    const key = JSON.stringify([m.seriesProvider, m.sourceSeriesId]);
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(m.matchId);
  }
  function covered(ids: string[]) {
    return countWhole(new Set(ids), groups);
  }
  function candidates(maps: Draft[]) {
    const indexed = maps.map(indexDraft);
    return maps.filter(m => targetById.has(m.matchId)).map(m => {
      const t = targetById.get(m.matchId)!;
      assert(m.seriesId && t.seriesKey === JSON.stringify(['opendota', m.seriesId]));
      const side = (dire: boolean) => m.players.filter(p => (p.slot >= 128) === dire).map(p => p.heroId);
      const radiant = side(false), dire = side(true);
      const counts = (h: typeof indexed) => beforePatch(h, m.matchId, m.seriesId, BigInt(m.startedAtUs), radiant, dire);
      const coverage = counts(indexed);
      const witnesses = indexed.flatMap(h => {
        const n = counts([h]);
        return n.allyA || n.allyB || n.enemy ? [{matchId: h.mid, radiantAlly: n.allyA, direAlly: n.allyB, enemy: n.enemy}] : [];
      });
      return {matchId: m.matchId, seriesKey: t.seriesKey, partition: t.window, coverage, witnesses,
        bothBlocks: coverage.allyA > 0 && coverage.allyB > 0 && coverage.enemy > 0};
    });
  }
  const releases = sources.receipts.map(r => {
    const window = bounds(r);
    const maps = window ? history.maps.filter(m => inWindow(m.startedAtUs, window)) : [];
    const rows = candidates(maps);
    const expanded = window && r.publishedAt < window.from
      ? candidates(history.maps.filter(m => inWindow(m.startedAtUs, {from: r.publishedAt, until: window.until}))) : rows;
    const sensitivityIds = expanded.filter(t => t.bothBlocks).map(t => t.matchId);
    return {patch: r.label, announcement: r.url, steamBuildId: r.releaseSteamBuildId || null, window,
      announcementSensitivity: {publishedAt: r.publishedAt, candidates: covered(expanded.map(t => t.matchId)),
        bothBlocks: covered(sensitivityIds), supportedIds: sensitivityIds},
      status: window ? 'identified_window' : 'missing_official_build_id', historyMaps: maps.map(m => m.matchId),
      candidates: covered(rows.map(t => t.matchId)), bothBlocks: covered(rows.filter(t => t.bothBlocks).map(t => t.matchId)), rows};
  });
  const rows = releases.flatMap(r => r.rows);
  const ids = rows.map(t => t.matchId);
  assert.equal(new Set(ids).size, ids.length, 'Overlapping target windows');
  const supportedIds = new Set(rows.filter(t => t.bothBlocks).map(t => t.matchId));
  const wholeSeries = [...groups].filter(([,members]) => [...members].every(id => supportedIds.has(id)))
    .map(([seriesKey, members]) => ({seriesKey, targets: [...members], supportingMaps: [...new Set(rows
      .filter(t => members.has(t.matchId)).flatMap(t => t.witnesses.map(w => w.matchId)))]}));
  const partitions = Object.fromEntries([...new Set(targets.rows.map(t => t.window))].map(name => {
    const selected = rows.filter(r => r.partition === name);
    return [name, {candidates: covered(selected.map(t => t.matchId)),
      bothBlocks: covered(selected.filter(t => t.bothBlocks).map(t => t.matchId))}];
  }));
  return {format: 'h3-official-release-window-coverage-v1', inputs, scope: targets.scope,
    timeBasis: 'first_tracker_commit_for_release_build_inclusive_to_next_steam_inf_commit_exclusive',
    seriesBasis: 'all_known_members_in_frozen_metadata', patchConfirmationFromDates: false,
    historyMaps: history.maps.length, targetMaps: targets.rows.length, identifiedWindows: releases.filter(r => r.window).length,
    candidates: covered(ids), bothBlocks: covered([...supportedIds]), partitions, wholeSeries, releases};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = review(), path = 'docs/evidence/s3-04-h3-official-release-windows.json';
  if (process.argv[2] === 'write') writeFileSync(path, JSON.stringify(report,null,2) + '\n', {flag: 'wx'});
  else {
    assert.equal(process.argv[2], 'verify');
    assert.deepEqual(report, JSON.parse(readFileSync(path,'utf8')));
  }
  console.log(JSON.stringify({windows: report.identifiedWindows, candidates: report.candidates,
    bothBlocks: report.bothBlocks, wholeSeries: report.wholeSeries}));
}
