import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDraftHeroContextFeatureBuilder} from './draft-hero-context-feature.mts';

async function readPinned(path: string, sha256: string): Promise<unknown> {
  const bytes = await readFile(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, 'Input SHA-256 mismatch');
  return JSON.parse(bytes.toString('utf8'));
}

const [historyPath, historySha, scenarioPath, scenarioSha, ...extra] = process.argv.slice(2);
assert(historyPath && historySha && scenarioPath && scenarioSha && !extra.length &&
  [historySha, scenarioSha].every(digest => /^[a-f0-9]{64}$/.test(digest)),
  'Usage: review-draft-hero-context.mts HISTORY.json SHA256 DRAFT.json SHA256');
const [history, scenario] = await Promise.all([readPinned(historyPath, historySha), readPinned(scenarioPath, scenarioSha)]);
const result = createDraftHeroContextFeatureBuilder(history)(scenario);
console.log(JSON.stringify({...result, inputs: {historySha256: historySha, draftSha256: scenarioSha}}, null, 2));
