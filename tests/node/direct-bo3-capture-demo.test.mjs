import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {captureDirectDemo} from '../../tools/research/direct-bo3-capture-demo.mjs';
import {rehearsalInput} from '../fixtures/series-forecast-rehearsal.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(),'direct-bo3-'));
  t.after(() => rm(path,{recursive:true,force:true}));
  return path;
}

test('direct Elo capture freezes the inputs and one witness across competing writers', async t => {
  const dir = await directory(t), input = rehearsalInput();
  const [a,b] = await Promise.all([captureDirectDemo(dir,input),captureDirectDemo(dir,input)]);
  assert.deepEqual(a,b);
  assert(a.observedBeforeScheduledStart);
  const receipt = JSON.parse(await readFile(join(dir,'direct-bo3-12.json')));
  assert.equal(receipt.status,'ready');
  assert.equal(receipt.candidateId,'direct-player-mean-elo-bo3-v1');
  const p = 1 / (1 + 10 ** (-receipt.features.features.eloDifference / 400));
  assert.equal(receipt.teamAWinProbability,p);
  assert.notEqual(p,p*p*(3-2*p));
  assert.deepEqual(receipt.input,input);
  input.target.editionId = '18';
  await assert.rejects(captureDirectDemo(dir,input),/conflicting input/);
});

test('insufficient history is recorded and cannot be replaced by a later calculation', async t => {
  const dir = await directory(t), input = rehearsalInput();
  input.history.maps = input.history.maps.slice(0,4);
  const record = await captureDirectDemo(dir,input);
  assert.equal(record.status,'unavailable');
  assert(record.reasons.includes('INSUFFICIENT_PLAYER_HISTORY'));
  assert.equal(JSON.parse(await readFile(join(dir,'direct-bo3-12.json'))).teamAWinProbability,null);
  await assert.rejects(captureDirectDemo(dir,rehearsalInput()),/conflicting input/);
});

test('a witness recovered exactly at the start is late and cannot backdate the receipt', async t => {
  const dir = await directory(t), input = rehearsalInput();
  const first = await captureDirectDemo(dir,input);
  await unlink(join(dir,'direct-bo3-12.witness.json'));
  t.mock.timers.enable({apis:['Date'],now:Date.parse(input.target.scheduledAt)});
  const recovered = await captureDirectDemo(dir,input);
  assert.equal(recovered.sha256,first.sha256);
  assert.equal(recovered.observedAt,input.target.scheduledAt);
  assert.equal(recovered.observedBeforeScheduledStart,false);
  input.target.seriesId = '14';
  await assert.rejects(captureDirectDemo(dir,input),/outside pre-series window/);
});

test('rejects a witness from another series and real inputs', async t => {
  const dir = await directory(t), input = rehearsalInput();
  await captureDirectDemo(dir,input);
  input.target.seriesId = '13';
  await captureDirectDemo(dir,input);
  await writeFile(join(dir,'direct-bo3-13.witness.json'),await readFile(join(dir,'direct-bo3-12.witness.json')));
  await assert.rejects(captureDirectDemo(dir,input),/witness receipt mismatch/);
  input.history.syntheticOnly = false;
  await assert.rejects(captureDirectDemo(dir,input),/synthetic pre-series inputs required/);
});
