/** Register only history used by the two reviewed PC2 1win packets. No target admission. */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {id, sha} from './exposure-ledger-core.mjs';
import {exposureSnapshot, fromKeys, sharedExposure} from './shared-exposure.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';

const packets = [
  {series:'1127063', context:'h3-context-inputs.json', count:6,
    hash:'b380fde3560ac250ad65d14171b0d19aa17614507b93dd22993e0de309ce49d7'},
  {series:'1127136', context:'h3-context-1127136.json', count:4,
    hash:'ccc615c8cc595998ca919ce187c3ce3f7f8c858f832e1d383aea149efa59112e'},
];
const approved = {
  '1126273':['8923499263'],
  '1126309':['8923722728','8923806812'],
  '1126385':['8923975844'],
  '1126853':['8926090488','8926374487'],
};

export function historyInventory(contexts) {
  const targets = new Set(contexts.flatMap(c => c.targets.map(t => id(t.mapId))));
  const targetSeries = new Set(contexts.flatMap(c => c.targets.map(t => id(t.seriesId))));
  const seen = new Map(), groups = {};
  for (const {donors, targets:rows} of contexts) {
    const used = new Set(rows.flatMap(t => t.donorIds));
    assert.deepEqual(new Set(Object.keys(donors)), used, 'unreferenced_or_missing_donor');
    for (const mid of used) {
      const donor = donors[mid], sid = id(donor.seriesId);
      assert.equal(id(donor.matchId), mid, 'wrong_map');
      assert(!targets.has(mid) && !targetSeries.has(sid), 'target_or_sibling');
      if (seen.has(mid)) {
        assert.deepEqual(seen.get(mid), donor, 'conflicting_donor');
        continue;
      }
      seen.set(mid, donor);
      (groups[sid] ??= []).push(mid);
    }
  }
  for (const maps of Object.values(groups)) maps.sort();
  assert.deepEqual(groups, approved, 'unexpected_history_scope');
  return fromKeys([...seen.keys()], Object.keys(groups).map(sid => JSON.stringify(['opendota',sid])));
}

export async function buildSnapshot(directory) {
  const contexts = [], inputs = {adapter:sha(await readFile(new URL(import.meta.url)))};
  for (const {series, context, count, hash} of packets) {
    const bytes = await readFile(join(directory, hash + '.json'));
    assert.equal(sha(bytes), hash, 'changed_packet');
    const packet = JSON.parse(bytes);
    assert.equal(packet.seriesId, series);
    const files = packet.files.filter(f => f.name === context);
    assert.equal(files.length, 1);
    const payload = Buffer.from(files[0].bytesBase64, 'base64');
    assert.equal(sha(payload), files[0].sha256, 'changed_context');
    const data = JSON.parse(payload);
    assert.equal(Object.keys(data.donors).length, count);
    assert.deepEqual(data.targets.map(t => t.mapId), packet.mapIds);
    assert(data.targets.every(t => t.seriesId === series));
    contexts.push(data);
    inputs['pc2_' + series] = hash;
  }
  return exposureSnapshot('series-review', inputs, historyInventory(contexts));
}

// Exercise the same exclusion logic used by BO3 and Draft Lab, independently by key.
export function checkExclusions(inventory) {
  const excluded = Object.fromEntries(Object.entries(inventory).map(([k,v]) => [k,new Set(v)]));
  const check = (seriesId, mapIds) => screenExposure({seriesId, mapIds, meetingId:null}, excluded);
  for (const [sid,maps] of Object.entries(approved)) {
    assert.equal(check(sid, []).status, 'excluded_whole_series', 'missing_series:' + sid);
    for (const mid of maps) {
      assert.equal(check(null, [mid]).status, 'excluded_whole_series', 'missing_map:' + mid);
    }
  }
}

async function main() {
  const [directory, mode = '--offline', ...extra] = process.argv.slice(2);
  assert(directory && !extra.length && ['--offline','--verify','--publish'].includes(mode),
    'usage: register-h3-1win-history.mjs PACKET_DIR [--offline | --verify | --publish]');
  const text = await buildSnapshot(directory);
  const revision = sha(text);
  const {inventory} = JSON.parse(text);
  checkExclusions(inventory);
  const summary = {mode, revision, inventory};
  if (mode !== '--offline') {
    const url = process.env.RESEARCH_DATABASE_URL;
    const before = await sharedExposure(url);
    if (mode === '--publish' && !before.revisions.includes(revision)) {
      await sharedExposure(url, text);
    }
    const after = mode === '--publish' ? await sharedExposure(url) : before;
    assert(after.revisions.includes(revision), 'revision_not_found');
    checkExclusions(after.inventory);
    Object.assign(summary, {observedAt:after.observedAt, revisions:after.revisions.length,
      inventorySha256:sha(after.revisions.join('')), alreadyRecorded:before.revisions.includes(revision)});
  }
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
