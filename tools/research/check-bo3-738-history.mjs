import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {gunzipSync} from 'node:zlib';
import {leagueMapOriginal, verifyValveMapParticipants} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {pinned, sha} from './research-inputs.mjs';

const [root, mode] = process.argv.slice(2);
assert(root && ['plan', 'capture', 'replay', 'gaps'].includes(mode));
const source = join(root, 'capture', '.tools');
const manifest = await pinned(join(root, 'capture', 'manifest.json'), '55465b35ee0ef01fd694a1d928f95ce8717b0abe6007e9276a2e0587e38c8060');
const discoveryDigest = 'b6e8eebf4998d0b1e5510d86cf38069963d6afea99d2442a8584ea45975c0bd1';
const discovery = await pinned(join(root, 'bo3-738-offline-history-candidates-20261205.json'), discoveryDigest);
const gaps = await pinned(join(root, 'bo3-738-pc1-history-gap-20261205.json'), discovery.historyGapSha256);
const references = gaps.sources.inventories;
const archives = ['research-history-pc2-20261123-inventory.json',
  'research-history-pc1-copy-pc2/files/.tools/research-history-pc1-20261123-inventory.json'];
const inventories = await Promise.all(archives.map((file, i) => pinned(join(source, file), references[i].sha256)));
const warmup = Math.max(...inventories.map(i => Date.parse(i.source.request.fromAt))) / 1000;
const firstTarget = Math.min(...gaps.series.map(s => Date.parse(s.cutoffUtc))) / 1000;
const slots = [0,1,2,3,4,128,129,130,131,132];
const known = inventories.map(({source: data}) => {
  const snapshot = Date.parse(data.request.snapshotAt);
  assert(data.identities.every(row => [row.knownAt, row.eventAt, row.fetchedAt].every(time => time === null || Date.parse(time) <= snapshot)));
  const verified = data.identities.filter(row => row.status === 'verified' && row.evidenceRef);
  const byPlayer = Map.groupBy(verified, row => row.playerId);
  const byAccount = Map.groupBy(verified, row => row.externalAccountId);
  return new Set([...byAccount].filter(([account, rows]) => {
    const players = new Set(rows.map(row => row.playerId));
    if (players.size !== 1) return false;
    const id = rows[0].playerId;
    return new Set(byPlayer.get(id).map(row => row.externalAccountId)).size === 1 &&
      !data.identities.some(row => row.status === 'rejected' && row.playerId === id && row.externalAccountId === account && row.evidenceRef);
  }).map(([account]) => account));
});
const positions = discovery.rows;
const index = new Map();
for (const [i, position] of positions.entries()) {
  const target = gaps.series.find(s => s.seriesId === position.seriesId);
  const member = target?.players.find(p => p.accountId === position.accountId);
  assert(member && position.cutoffUtc === target.cutoffUtc &&
    position.deficit === member.pc1.deficit && position.deficit === member.pc2.deficit);
  for (const id of new Set(position.unverifiedCandidateMapIds)) {
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(i);
  }
}
const maps = new Map();
const discoveredMaps = new Map();
for (const path of Object.keys(manifest.files).filter(p => /^\.tools\/bo3-history-pages\/[a-f0-9]{64}\.json\.gz$/.test(p)).sort()) {
  const name = path.split('/').at(-1);
  const compressed = await readFile(join(root, 'capture', path));
  assert.equal(sha(compressed), manifest.files[path].sha256);
  const page = JSON.parse(gunzipSync(compressed));
  assert.equal(sha(page.content), page.payloadSha256);
  for (const row of JSON.parse(page.content).rows) {
    if (!index.has(row.match_id)) continue;
    if (discoveredMaps.has(row.match_id)) assert.deepEqual(discoveredMaps.get(row.match_id), row);
    discoveredMaps.set(row.match_id, row);
    if (row.lobby_type !== 1 || !['professional', 'premium'].includes(row.tier) ||
      !Number.isSafeInteger(row.start_time) || row.start_time < warmup || !Number.isSafeInteger(row.duration) ||
      row.duration <= 0 || row.start_time + row.duration >= firstTarget || !/^[1-9]\d*$/.test(row.series_id)) continue;
    if (!Array.isArray(row.slots) || row.slots.length !== 10 || new Set(row.slots.map(p => p[1])).size !== 10 ||
      !slots.every(s => row.slots.some(([slot, account]) => slot === s && known.every(set => set.has(account))))) continue;
    if (maps.has(row.match_id)) assert.deepEqual(maps.get(row.match_id).row, row);
    else maps.set(row.match_id, {row, page: name, pageSha256: page.payloadSha256});
  }
}
const ordered = [...maps.values()].sort((a,b) => b.row.start_time - a.row.start_time || a.row.match_id.localeCompare(b.row.match_id));
const remaining = positions.map(p => p.deficit);
const selected = [];
while (true) {
  let best, gain = 0;
  for (const map of ordered) {
    if (selected.includes(map)) continue;
    const benefit = index.get(map.row.match_id).filter(i => remaining[i] > 0).length;
    if (benefit > gain) { best = map; gain = benefit; }
  }
  if (!best) break;
  selected.push(best);
  for (const i of index.get(best.row.match_id)) {
    const p = positions[i], row = best.row;
    assert(row.slots.some(([,account]) => account === p.accountId) && row.series_id !== p.seriesId);
    assert((row.start_time + row.duration) * 1000 < Date.parse(p.cutoffUtc));
    remaining[i] = Math.max(0, remaining[i] - 1);
  }
}
console.log({qualifiedCandidates: maps.size, selected: selected.length, possibleShortfall: remaining.reduce((a,b) => a+b, 0)});
if (mode === 'plan') process.exit(0);
const receipts = join(root, 'valve-history');
if (mode === 'capture') await mkdir(receipts, {recursive:true});
const credited = positions.map(() => []);
const checked = [];
for (const {row, page, pageSha256} of selected) {
  const id = row.match_id, url = leagueMapOriginal(row.leagueid, id), file = join(receipts, id + '.json');
  let receipt;
  try { receipt = JSON.parse(await readFile(file)); }
  catch (error) {
    if (error.code !== 'ENOENT' || mode !== 'capture') throw error;
    await delay(1100);
    const response = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(20000)});
    assert(response.ok, 'Valve returned HTTP ' + response.status + ' for ' + id);
    const body = await response.text();
    receipt = {url, fetchedAt:new Date().toISOString(), sha256:sha(body), body};
    await writeFile(file, JSON.stringify(receipt), {flag:'wx'});
  }
  assert.equal(receipt.url, url);
  assert.equal(sha(receipt.body), receipt.sha256);
  const result = {id, leagueId:row.leagueid, seriesId:row.series_id, page, pageSha256, valveSha256:receipt.sha256,
    fetchedAt:receipt.fetchedAt, status:'confirmed'};
  try {
    const proof = verifyValveMapParticipants({bytes:Buffer.from(receipt.body), encoding:'identity',
      fetchedAt:receipt.fetchedAt, sourceUrl:url}, row.leagueid, id);
    const raw = JSON.parse(receipt.body);
    assert.equal(raw.lobby_type, 1);
    assert.equal(Date.parse(proof.startedAt), row.start_time * 1000);
    assert.equal(raw.duration, row.duration);
    assert(Date.parse(receipt.fetchedAt) >= (row.start_time + row.duration) * 1000);
    assert.deepEqual(proof.players.map(p => [p.playerSlot, p.accountId]), [...row.slots].sort((a,b) => a[0]-b[0]));
    for (const i of index.get(id)) credited[i].push(id);
  } catch (error) {
    result.status = 'mismatch';
    result.reason = error.name;
  }
  checked.push(result);
}
const rows = positions.map(({seriesId, accountId, cutoffUtc, deficit}, i) => ({seriesId, accountId, cutoffUtc,
  deficit, verifiedMapIds:credited[i], remaining:Math.max(0, deficit - credited[i].length)}));
const report = {format:'bo3-738-retrospective-history-participation-v1', discoveryDigest, qualifiedCandidates:maps.size,
  checked, rows, summary:{checked:checked.length, confirmed:checked.filter(m => m.status === 'confirmed').length,
    positionsCovered:rows.filter(r => r.remaining === 0).length, remaining:rows.reduce((n,r) => n+r.remaining, 0),
    seriesCovered:[...Map.groupBy(rows, r => r.seriesId).values()].filter(group => group.every(r => !r.remaining)).length}};
const output = join(root, 'bo3-738-valve-history.json'), bytes = JSON.stringify(report,null,2)+'\n';
if (mode === 'capture') await writeFile(output,bytes,{flag:'wx'});
else assert.equal(await readFile(output,'utf8'), bytes);
console.log(report.summary, sha(bytes));
if (mode === 'gaps') {
  for (const gap of rows.filter(r => r.remaining)) {
    const position = positions.find(p => p.seriesId === gap.seriesId && p.accountId === gap.accountId);
    const alternatives = position.unverifiedCandidateMapIds.filter(id => !gap.verifiedMapIds.includes(id)).map(id => {
      const m = discoveredMaps.get(id);
      assert(m && m.series_id !== gap.seriesId && (m.start_time + m.duration) * 1000 < Date.parse(gap.cutoffUtc));
      const missing = m.slots.map(([,account]) => account).filter(account => !known.every(set => set.has(account)));
      return {id, seriesId:m.series_id, missing, beforeWarmup:m.start_time < warmup,
        beforeFirstTarget:m.start_time + m.duration < firstTarget, tenSlots:slots.every(s => m.slots.some(([n]) => n === s)) &&
          m.slots.length === 10 && new Set(m.slots.map(p => p[1])).size === 10};
    });
    const inWindow = alternatives.filter(m => !m.beforeWarmup && m.tenSlots);
    console.log(JSON.stringify({seriesId:gap.seriesId, accountId:gap.accountId, remaining:gap.remaining,
      otherCandidates:alternatives.length, distinctTenInWindow:inWindow.length,
      allIdentitiesConfirmed:inWindow.filter(m => !m.missing.length).length,
      samples:inWindow.sort((a,b) => a.missing.length - b.missing.length || b.id.localeCompare(a.id)).slice(0,5)}));
  }
}
