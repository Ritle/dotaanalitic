import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const inputs = {
  references: 'ccd4ae1eb3f926918a8d118ef2e4aeeb955428165bae75cdeb06adaeb0771801',
  pc2: '4adbbe00e174c156c01976e8b408521fbc4d21467b10f4915db83fa09f6bf93e',
  screening: '3874359884c049be92849e1793d9a8a5a831f92eb9def35129fef81d7fbf2d96'
};
const fields = ['duration', 'leagueid', 'lobby_type', 'match_id', 'series_id', 'slots', 'start_time', 'tier'];
const sorted = values => [...values].sort();
const sha = data => createHash('sha256').update(data).digest('hex');

function checkedBytes(bytes, digest) {
  assert.equal(sha(bytes), digest, 'SHA-256 mismatch: ' + digest);
  return bytes;
}

function decodeReceipt(bytes, source) {
  checkedBytes(bytes, source.sha256);
  const compressed = source.path.endsWith('.json.gz');
  const receipt = JSON.parse(compressed ? gunzipSync(bytes) : bytes);
  const queryDigest = compressed ? receipt.querySha256 : sha(receipt.sql);
  assert.match(queryDigest, /^[a-f0-9]{64}$/);
  assert.equal(source.path, '.tools/' + source.family + '/' + queryDigest + (compressed ? '.json.gz' : '.json'));
  assert.equal(receipt.fetchedAt, source.fetchedAt);
  assert.equal(receipt.payloadSha256, source.payloadSha256);
  checkedBytes(receipt.content, source.payloadSha256);
  return receipt;
}

function readRows(receipt) {
  const result = JSON.parse(receipt.content);
  assert.equal(result.command, 'SELECT');
  assert.equal(result.err, null);
  assert.deepEqual(sorted(result.fields.map(field => field.name)), fields);
  assert.equal(result.rows.length, result.rowCount);
  for (const row of result.rows) {
    assert.deepEqual(sorted(Object.keys(row)), fields);
    assert.ok(Array.isArray(row.slots) && row.slots.every(pair =>
      Array.isArray(pair) && pair.length === 2 && Number.isInteger(pair[0]) &&
      (pair[1] === null || (typeof pair[1] === 'string' && /^\d+$/.test(pair[1])))), 'Unexpected slot projection');
  }
  return result.rows;
}

export function verifyPages(references, pc2, screening, loadBytes) {
  assert.equal(pc2.referencesSha256, inputs.references);
  assert.deepEqual(pc2.missingOrMismatched, []);
  assert.equal(pc2.exclusionsRetained, true);
  assert.equal(screening.registrationAllowed, false);
  assert.deepEqual(pc2.sourceFiles.map(s => [s.path, s.sha256]), references.sourceFiles.map(s => [s.path, s.sha256]));
  assert.equal(new Set(pc2.sourceFiles.map(s => s.sha256)).size, pc2.sourceFiles.length);
  const targets = new Map(references.targets.map(t => [t.seriesId, t]));
  const claims = new Map(pc2.series.map(t => [t.seriesId, t]));
  assert.equal(targets.size, references.targets.length);
  assert.equal(claims.size, pc2.series.length);
  assert.deepEqual(sorted(targets.keys()), sorted(claims.keys()));
  const editions = new Map(screening.editions.map(e => [e.leagueId, e]));
  const uniqueMaps = new Set();
  const observed = new Map();
  const byLeague = new Map();
  const packPages = new Map();
  const packOverlap = new Set();
  let packedPageCount = 0;
  for (const digest of new Set(pc2.sourceFiles.map(source => source.developmentPackSha256))) {
    const archive = JSON.parse(gunzipSync(checkedBytes(loadBytes(digest), digest)));
    const pages = Array.isArray(archive) ? archive : archive.pages;
    const index = new Map();
    for (const page of pages) {
      checkedBytes(page.content, page.payloadSha256);
      const query = page.querySha256 ?? sha(page.sql);
      assert.ok(!index.has(query), 'Duplicate query in development pack');
      index.set(query, page);
      for (const row of readRows(page)) {
        const edition = editions.get(row.leagueid);
        if (edition?.candidateSeriesIds.includes(row.series_id) || edition?.heldSeriesIds?.includes(row.series_id)) {
          packOverlap.add(row.series_id);
        }
      }
    }
    packedPageCount += pages.length;
    packPages.set(digest, index);
  }
  let rowsRead = 0;
  for (const target of targets.values()) {
    const claim = claims.get(target.seriesId);
    const edition = editions.get(target.leagueId);
    assert.ok(edition?.excludedSeries.find(s => s.seriesId === target.seriesId)?.sources.includes(references.registryRevision),
      'Target missing from frozen exclusions');
    assert.ok(![...edition.candidateSeriesIds, ...(edition.heldSeriesIds ?? [])].includes(target.seriesId));
    assert.equal(claim.leagueId, target.leagueId);
    assert.deepEqual(sorted(claim.mapIds), sorted(target.mapIds));
    for (const id of target.mapIds) {
      assert.ok(!uniqueMaps.has(id), 'Repeated target map');
      uniqueMaps.add(id);
    }
    observed.set(target.seriesId, new Set());
  }
  for (const [index, source] of pc2.sourceFiles.entries()) {
    const receipt = decodeReceipt(loadBytes(source.sha256), source);
    const packed = packPages.get(source.developmentPackSha256).get(receipt.querySha256 ?? sha(receipt.sql));
    assert.ok(packed, 'Receipt absent from development pack');
    assert.deepEqual(receipt, packed, 'Development pack receipt differs');
    assert.deepEqual(source.fields, fields);
    const rows = readRows(receipt);
    rowsRead += rows.length;
    const seen = new Map();
    for (const row of rows) {
      const target = targets.get(row.series_id);
      if (!target) {
        assert.ok(!uniqueMaps.has(row.match_id), 'Target map attributed to another series');
        continue;
      }
      assert.equal(row.leagueid, target.leagueId, 'Target league mismatch');
      assert.ok(target.mapIds.includes(row.match_id), 'Unexpected map in target series');
      if (!seen.has(target.seriesId)) seen.set(target.seriesId, []);
      seen.get(target.seriesId).push(row.match_id);
      observed.get(target.seriesId).add(row.match_id);
    }
    assert.deepEqual(sorted(seen.keys()), sorted(references.sourceFiles[index].seriesIds), 'Page series mismatch');
    for (const [seriesId, maps] of seen) {
      const matches = claims.get(seriesId).sources.filter(s => s.fileIndex === index);
      assert.equal(matches.length, 1);
      assert.deepEqual(sorted(maps), sorted(matches[0].observedMapIds), 'Page map mismatch');
    }
  }
  for (const target of targets.values()) {
    const claim = claims.get(target.seriesId);
    assert.equal(claim.sources.length, references.sourceFiles.filter(s => s.seriesIds.includes(target.seriesId)).length);
    assert.deepEqual(sorted(observed.get(target.seriesId)), sorted(target.mapIds), 'Incomplete target coverage');
    assert.deepEqual(sorted(claim.referencedMapsObserved), sorted(target.mapIds));
    assert.deepEqual(claim.referencedMapsNotInThesePages, []);
    const league = byLeague.get(target.leagueId) ?? { leagueId: target.leagueId, series: 0, maps: 0 };
    league.series++;
    league.maps += target.mapIds.length;
    byLeague.set(target.leagueId, league);
  }
  return {
    format: 'bo3-primary-exclusion-verification-v1', inputs,
    files: pc2.sourceFiles.length, rowsRead, excludedSeries: targets.size, distinctTargetMaps: uniqueMaps.size,
    developmentPacks: [...packPages.keys()], packedPageCount, candidateOrHeldSeriesSeenInPacks: sorted(packOverlap),
    byLeague: [...byLeague.values()].sort((a, b) => Number(a.leagueId) - Number(b.leagueId)),
    verifiedRowFields: fields, originalScreenCandidates: screening.editions
      .filter(e => e.screen === 'previous_screen').reduce((sum, e) => sum + e.candidateCount, 0),
    dreamLeague27Held: editions.get('18988')?.heldSeriesIds.length ?? 0, registrationAllowed: false
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [directory, output] = process.argv.slice(2);
  assert.ok(directory, 'Expected directory with <sha256>.json objects and optional output file');
  const loadBytes = digest => readFileSync(join(directory, digest + '.json'));
  const readInput = digest => JSON.parse(checkedBytes(loadBytes(digest), digest));
  const report = verifyPages(readInput(inputs.references), readInput(inputs.pc2), readInput(inputs.screening), loadBytes);
  const json = JSON.stringify(report, null, 2) + '\n';
  if (output) writeFileSync(output, json, { flag: 'wx' });
  else process.stdout.write(json);
}
