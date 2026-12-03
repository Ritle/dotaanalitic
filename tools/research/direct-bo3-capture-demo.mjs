import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {link, mkdir, readFile, unlink, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {candidateSha} from '../../scripts/lib/v1-candidate-files.mjs';
import {frozenSpec, specSha256} from './direct-elo-bo3-assessment.mjs';
import {scoreDirectEloBO3} from './direct-elo-bo3-spec.mjs';
import {prepareSeriesRehearsal} from './series-forecast-rehearsal.mjs';
import {rehearsalInput} from '../../tests/fixtures/series-forecast-rehearsal.mjs';

// Readers always see the first complete version, including during simultaneous retries.
async function firstRecord(path, create) {
  try { return await readFile(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const body = await create();
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(body) + '\n', {flag:'wx', flush:true, mode:0o600});
    try { await link(temp, path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return readFile(path);
}

export async function captureDirectDemo(directory, input) {
  const target = input.target;
  assert.equal(target.provider, 'synthetic');
  assert.match(target.seriesId, /^[1-9]\d{0,18}$/);
  const spec = await frozenSpec();
  const path = join(directory, 'direct-bo3-' + target.seriesId);
  const calculate = async preparedAt => {
    const {input:validated, runtime, features} = await prepareSeriesRehearsal(input, preparedAt);
    const scores = scoreDirectEloBO3(target.bestOf, features);
    return {format:'synthetic-direct-bo3-capture-v1', syntheticOnly:true, deployable:false,
      independentEvaluation:false, candidateId:spec.candidateId, specSha256,
      preparedAt, input:validated, runtime, features,
      status:features.status, reasons:features.reasons, teamAWinProbability:scores?.directElo ?? null};
  };
  await mkdir(directory, {recursive:true});
  const bytes = await firstRecord(path + '.json', () =>
    calculate(new Date().toISOString().replace('Z','000Z')));
  const receipt = JSON.parse(bytes);
  assert.deepEqual(receipt, await calculate(receipt.preparedAt), 'conflicting input or receipt replay mismatch');
  const sha256 = candidateSha(bytes);
  // Sample the clock only after reading the published bytes. Recovery after a crash gets its own clock.
  const witness = JSON.parse(await firstRecord(path + '.witness.json', () =>
    ({receiptSha256:sha256, observedAt:new Date().toISOString()})));
  assert.equal(witness.receiptSha256, sha256, 'witness receipt mismatch');
  assert.equal(new Date(witness.observedAt).toISOString(), witness.observedAt);
  assert(Date.parse(witness.observedAt) >= Date.parse(receipt.preparedAt), 'local clock moved backwards');
  return {seriesId:target.seriesId, sha256, status:receipt.status, reasons:receipt.reasons,
    observedAt:witness.observedAt, observedBeforeScheduledStart:Date.parse(witness.observedAt) < Date.parse(target.scheduledAt)};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory, ...extra] = process.argv.slice(2);
  assert(directory && !extra.length, 'usage: direct-bo3-capture-demo.mjs DIRECTORY');
  const ready = rehearsalInput(), missing = rehearsalInput();
  missing.target.seriesId = '13';
  missing.history.maps = missing.history.maps.slice(0,4);
  for (const input of [ready, missing]) console.log(JSON.stringify(await captureDirectDemo(directory,input)));
}
