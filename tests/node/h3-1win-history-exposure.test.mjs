import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rmdir, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {buildSnapshot, checkExclusions, historyInventory} from '../../tools/research/register-h3-1win-history.mjs';
import {prepareUnrevealedCohort} from '../../tools/research/prepare-unrevealed-conditional-cohort.mjs';

// Minimal metadata fixture. No player data or results.
const pairs = [
  ['8923499263','1126273'], ['8923722728','1126309'], ['8923806812','1126309'],
  ['8926090488','1126853'], ['8923975844','1126385'], ['8926374487','1126853']
];
function contexts() {
  return [6,4].map((n,i) => {
    const donors = Object.fromEntries(pairs.slice(0,n).map(([matchId,seriesId]) => [matchId,{matchId,seriesId}]));
    return {donors, targets:[{mapId:String(i+1),seriesId:String(i+3),donorIds:Object.keys(donors)}]};
  });
}

test('overlapping PC2 packets yield only six maps and four native series in either order', () => {
  const inventory = historyInventory(contexts());
  assert.deepEqual(inventory, historyInventory(contexts().reverse()));
  assert.deepEqual(inventory.mapIds, pairs.map(([mid]) => mid).sort());
  assert.deepEqual(inventory.openDotaSeriesIds, ['1126273','1126309','1126385','1126853']);
  assert.deepEqual(inventory.pandaScoreMeetingIds, []);
  checkExclusions(inventory);
});

test('reject missing, contradictory, unreferenced and out-of-scope history', () => {
  const [mid] = pairs[0];
  const changes = [
    c => { delete c[0].donors[mid]; },
    c => { c[1].donors[mid].seriesId = '9'; },
    c => { c[0].targets[0].donorIds.shift(); },
    c => { c[0].donors[pairs[5][0]].seriesId = '9'; },
    c => { c[0].donors[mid].matchId = '9'; },
    c => { c[1].targets[0].mapId = pairs[5][0]; },
    c => { c[1].targets[0].seriesId = pairs[5][1]; },
  ];
  for (const change of changes) {
    const data = contexts();
    change(data);
    assert.throws(() => historyInventory(data), assert.AssertionError);
  }
});

test('a map hit cannot mask a missing series registration, or vice versa', () => {
  for (const key of ['mapIds','openDotaSeriesIds']) {
    const inventory = historyInventory(contexts());
    inventory[key].pop();
    assert.throws(() => checkExclusions(inventory), /missing_(map|series)/);
  }
});

test('immutable VPS receipt binds the exact deduplicated inventory and no other changes', async () => {
  const file = new URL('../../docs/evidence/s3-04-h3-1win-history-exposure.json', import.meta.url);
  const {revision,snapshot,before,after,historyBySeries} = JSON.parse(await readFile(file));
  assert.equal(sha(JSON.stringify(snapshot)), revision);
  assert.equal(revision, '3070b64ae080af02fc315f755a7524e962dea890351b48a1d515c063aee84a20');
  assert.deepEqual(snapshot.inventory, historyInventory(contexts()));
  for (const [mid,sid] of pairs) assert(historyBySeries[sid].includes(mid));
  assert.equal(Object.values(historyBySeries).flat().length, 6);
  assert.equal(after.revisions, before.revisions+1);
  for (const [key,added] of Object.entries(snapshot.inventory)) {
    assert.equal(after.counts[key], before.counts[key] + added.length);
  }
});

test('a different packet fails the input digest check before parsing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'h3-1win-'));
  const path = join(dir, 'b380fde3560ac250ad65d14171b0d19aa17614507b93dd22993e0de309ce49d7.json');
  await writeFile(path, 'not a packet', {flag:'wx'});
  t.after(async () => {await unlink(path); await rmdir(dir);});
  await assert.rejects(buildSnapshot(dir), /changed_packet/);
});

test('both conditional modes exclude a series even if only one kind of ID is supplied', () => {
  const at = '2026-12-17T13:00:00.000Z', hash = 'a'.repeat(64);
  const inventory = historyInventory(contexts());
  for (const mode of ['bo3','draft_lab_h2']) {
    const targets = [
      ...inventory.mapIds.map(mid => ({seriesId:null,mapIds:[mid]})),
      ...inventory.openDotaSeriesIds.map(seriesId => ({seriesId,mapIds:[]})),
      {seriesId:'999',mapIds:['998']}
    ].map((row,i) => ({...row,meetingId:String(i+1),bestOf:3,review:'unrevealed',
      editionId:'1',firstStartedAt:'2026-12-17T12:00:00.000Z'}));
    const review = prepareUnrevealedCohort({format:'unrevealed-conditional-cohort-review-v1',mode,targets,
      fromInclusive:'2026-12-17T00:00:00.000Z',untilExclusive:'2026-12-18T00:00:00.000Z',
      editionIds:['1'], reviewedAt:at, metadataSha256:hash, candidateManifestSha256:hash, evaluationPolicySha256:hash},
    [inventory],at);
    assert.equal(review.candidates, 1);
    assert(review.rows.slice(0,-1).every(row => row.decision === 'excluded_whole_series'));
    assert.equal(review.rows.at(-1).decision, 'conditional_candidate');
    assert.equal(review.registered, false);
  }
});
