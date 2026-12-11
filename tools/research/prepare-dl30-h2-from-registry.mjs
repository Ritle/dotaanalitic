import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildFiles} from './build-dl30-h2-enrollment.mjs';
import {compileDl31SourceRuntime} from './build-dl31-source-archive.mjs';
import {capturePageFiles} from './capture-dl30-h2-final-league-page.mjs';

export async function prepareFromRegistry(args, capturePage = capturePageFiles) {
  const [membership, membershipSha, archive, archiveSha, graph, graphSha, inventory, inventorySha, output, retry] = args;
  assert(args.length === 9 || (args.length === 10 && retry === '--retry-incomplete'),
    'expected_four_path_sha_pairs_output_and_optional_retry');
  assert([membershipSha, archiveSha, graphSha, inventorySha].every(value => /^[a-f0-9]{64}$/.test(value)),
    'pinned_hash_required');

  const page = await capturePage(retry ? [membership, membershipSha, retry] : [membership, membershipSha]);
  if (page.status !== 'page_ready') return page;

  compileDl31SourceRuntime();
  const enrollment = await buildFiles([
    membership, membershipSha, archive, archiveSha, graph, graphSha,
    page.output, page.sha256, inventory, inventorySha, output
  ]);
  return {status: enrollment.denominatorComplete ? 'enrollment_ready' : 'enrollment_incomplete', enrollment, page};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  prepareFromRegistry(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result));
    if (result.status !== 'enrollment_ready') process.exitCode = 2;
  }).catch(error => {
    console.error(/^[a-z0-9_]+$/.test(error.message) ? error.message : 'dl30_h2_preparation_failed');
    process.exitCode = 1;
  });
}
