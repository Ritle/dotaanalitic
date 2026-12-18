import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {buildSnapshot, checkExclusions, historyInventory, run}
  from '../../tools/research/register-h3-calibration-history.mjs';

const path = new URL('../../docs/evidence/s3-04-h3-calibration-provenance.json', import.meta.url);
const report = JSON.parse(await readFile(path));
const expected = {mapIds:['8885275216','8885470551','8885723512'],
  openDotaSeriesIds:['1118055','1118078','1118150'], pandaScoreMeetingIds:[]};

test('exact used maps and whole series are independently blocked, offline by default', async () => {
  const snapshot = await buildSnapshot();
  const result = await run('--offline', () => assert.fail('database access'));
  assert.equal(result.revision, snapshot.revision);
  assert.deepEqual(result.inventory, expected);
  checkExclusions(expected);
  for (const field of ['mapIds','openDotaSeriesIds']) {
    assert.throws(() => checkExclusions({...expected, [field]:expected[field].slice(1)}), /incomplete_exclusion/);
  }
});

test('rejects additions, unrelated packets, target reassignment and missing dependencies', () => {
  for (const edit of [
    r => { r.exposureBefore.missingBySeries['1118055'].push('9'); },
    r => { r.maps['8885275216'].target = true; },
    r => { r.maps['8885275216'].seriesId = '9'; },
    r => { r.maps['8885275216'].historyPackets = ['archive']; },
    r => { r.maps['8885275216'].usedBy.push('9'); }
  ]) {
    const changed = structuredClone(report);
    edit(changed);
    assert.throws(() => historyInventory(changed));
  }
});

test('never writes on verify, duplicate publish or changed revision list', async () => {
  const {revision} = await buildSnapshot();
  const state = {revisions:[revision], inventory:expected};
  const registry = async (_,text) => {
    assert.equal(text, undefined);
    return state;
  };
  assert.equal((await run('--verify', registry)).alreadyRecorded, true);
  assert.equal((await run('--publish', registry)).alreadyRecorded, true);
  state.revisions = [];
  await assert.rejects(run('--verify', registry), /revision_not_found/);
  await assert.rejects(run('--publish', registry), /review_updated_registry_first/);
  await assert.rejects(run('--invalid', registry));
});
