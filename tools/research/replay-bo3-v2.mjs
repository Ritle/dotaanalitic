import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {hash} from './bo3-v2-map-receipts.mjs';
import {evaluate} from './bo3-v2-results.mjs';

// Read receipts directly: offline verification must never refill a missing batch.
const [dir]=process.argv.slice(2);assert(dir);
const read=name=>readFile(join(dir,name));
const planBytes=await read('s3-09-bo3-v2-registration.json');
const reportBytes=await read('s3-09-bo3-v2-result.json');
const plan=JSON.parse(planBytes),report=JSON.parse(reportBytes);
assert.equal(hash(planBytes),report.planSha256);
for(const [path,sha] of Object.entries(plan.executable))assert.equal(hash(await readFile(path)),sha,path);
const f=await read('s3-09-bo3-v2-features.json');assert.equal(hash(f),plan.featuresSha256);
const features=JSON.parse(f);
const inputs=JSON.parse(await read('s3-09-bo3-v2-replay-inputs.json'));
const registered=await read('s3-09-bo3-earlier-elo-input.json');
assert.equal(hash(registered),features.sourceHashes['s3-09-bo3-earlier-elo-input.json']);
const slots=Object.groupBy(JSON.parse(registered).accounts.rows,r=>r.match_id);
const rows=[],sources=[];
for(const receipt of inputs.targetReceipts){
  assert.equal(hash(receipt.body),receipt.sha256);
  const {query,sha256,fetchedAt}=receipt;
  sources.push({query,sha256,fetchedAt});rows.push(...JSON.parse(receipt.body).rows);
}
const receiptBytes=Buffer.from(JSON.stringify({rows,sources})+'\n');assert.equal(hash(receiptBytes),report.receiptSha256);
const evaluation=await evaluate(features,rows,slots);assert.deepEqual(evaluation,report.evaluation);
console.log(hash(reportBytes),evaluation.gate.status,evaluation.overall.correct,evaluation.overall.n);
