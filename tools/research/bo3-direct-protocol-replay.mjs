import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hashV1 } from '../../packages/prediction/dist/v1-integrity.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { seriesCandidateProbability } from '../../packages/prediction/dist/series/candidate.js';
import { prepareSeriesRehearsal } from './series-forecast-rehearsal.mjs';
import { rehearsalInput } from '../../tests/fixtures/series-forecast-rehearsal.mjs';

const root = new URL('../../', import.meta.url);
const policyPath = 'tools/research/bo3-direct-prospective-policy.json';
const runtimeManifest = 'docs/evidence/s3-09-bo3-candidate-manifest.json';
const runtimeDigest = '5d31f20f03bf2cd1e6802f990e54ee3bc8f6cebaddfffb324cdc000a22043afb';
const evidence = new URL('docs/evidence/s3-09-bo3-direct-protocol-replay.json', root);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Offline demonstration only. The existing rehearsal validates the pre-start clocks,
// ten identities, target boundaries and history before returning the feature snapshot.
export async function replayDirectProbe(input, preparedAt) {
  const receipt = await prepareSeriesRehearsal(input, preparedAt);
  const feature = receipt.features;
  const p = feature.status === 'ready' ? eloLink(feature.features.eloDifference) : null;
  return {
    syntheticOnly: true, issued: false, preparedAt, inputSha256: hashV1(input),
    featureSha256: feature.fingerprint, status: feature.status, reasons: feature.reasons,
    eloDifference: feature.features?.eloDifference ?? null, direct: p,
    iidBo3: p === null ? null : seriesCandidateProbability(p, 3), constant: p === null ? null : 0.5
  };
}

async function manifest() {
  const bytes = await readFile(new URL(policyPath, root));
  const policy = JSON.parse(bytes);
  for (const ref of Object.values(policy.sourcePolicies)) {
    assert.equal(sha(await readFile(new URL(ref.path, root))), ref.sha256, ref.path);
  }
  // This older manifest supplies only the shared runtime and dependency closure.
  // Candidate selection and comparator roles are bound by the new protocol digest.
  execFileSync(process.execPath, ['tools/research/series-candidate-manifest.mjs',
    'verify', runtimeManifest, runtimeDigest], { cwd: fileURLToPath(root) });
  const input = rehearsalInput();
  const preparedAt = '2026-11-21T00:00:00.000000Z';
  const ready = await replayDirectProbe(input, preparedAt);
  assert.equal(ready.status, 'ready');
  const short = structuredClone(input);
  short.history.maps = short.history.maps.slice(0, 4);
  const unavailable = await replayDirectProbe(short, preparedAt);
  assert.deepEqual(unavailable.reasons, ['INSUFFICIENT_PLAYER_HISTORY']);
  return {
    format: 'bo3-direct-prospective-recipe-v1', candidateId: policy.candidate.id,
    policyPath, policySha256: sha(bytes), replaySha256: sha(await readFile(new URL(import.meta.url))),
    sharedRuntime: { path: runtimeManifest, sha256: runtimeDigest }, registered: false, deployable: false,
    probes: { ready, unavailable }
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [mode, ...extra] = process.argv.slice(2);
  assert(!extra.length && ['create', 'verify'].includes(mode), 'expected create or verify');
  const bytes = JSON.stringify(await manifest(), null, 2) + '\n';
  if (mode === 'create') await writeFile(evidence, bytes, { flag: 'wx' });
  else assert.equal(await readFile(evidence, 'utf8'), bytes, 'protocol or replay changed');
  console.log(mode, sha(bytes));
}
