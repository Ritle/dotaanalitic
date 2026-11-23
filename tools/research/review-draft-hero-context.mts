import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createDraftHeroContextFeatureBuilder} from './draft-hero-context-feature.mts';
import {createDraftHeroProfileBuilder} from './draft-hero-profiles.mts';

async function readPinned(path: string, sha256: string): Promise<unknown> {
  const bytes = await readFile(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, 'Input SHA-256 mismatch');
  return JSON.parse(bytes.toString('utf8'));
}

const [historyPath, historySha, scenarioPath, scenarioSha, ...optional] = process.argv.slice(2);
const [cataloguePath, catalogueSha] = optional;
assert(historyPath && historySha && scenarioPath && scenarioSha &&
  (!optional.length || optional.length === 2 && cataloguePath && catalogueSha) &&
  [historySha, scenarioSha, ...optional.slice(1)].every(digest => /^[a-f0-9]{64}$/.test(digest)),
  'Usage: review-draft-hero-context.mts HISTORY.json SHA256 DRAFT.json SHA256 [CATALOGUE.json SHA256]');
const [history, scenario, catalogue] = await Promise.all([readPinned(historyPath, historySha), readPinned(scenarioPath, scenarioSha),
  cataloguePath && catalogueSha ? readPinned(cataloguePath, catalogueSha) : undefined]);
const result = createDraftHeroContextFeatureBuilder(history)(scenario);
const heroProfile = catalogue === undefined ? undefined : createDraftHeroProfileBuilder(catalogue)(result.scenario);
console.log(JSON.stringify({...result, heroProfile,
  inputs: {historySha256: historySha, draftSha256: scenarioSha, heroCatalogueSha256: catalogueSha}}, null, 2));
