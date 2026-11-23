import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const [action, input, ...extra] = process.argv.slice(2);
const credentialField = /^(?:authSessions?|sessionToken|tokenHash|passwordHash|password|apiToken|apiKey|authorization|cookie|ownerUserId|databaseUrl)$/i;
const credentialText = /[?&](?:api[_-]?key|access[_-]?token|token|password|secret|signature)=|[a-z]+:\/\/[^\s/]+:[^\s/]+@|\$argon2(?:id|i|d)\$/i;

function checkCredentialIndicators(value) {
  if (typeof value === 'string') {
    assert(!credentialText.test(value), 'Credential marker in research data');
  } else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      assert(!credentialField.test(key.replaceAll('_', '')), 'Credential field in research data');
      checkCredentialIndicators(nested);
    }
  }
}

try {
  assert(['prepare', 'verify'].includes(action) && input && !extra.length,
    'Usage: shared-research-history prepare .tools/research-history-pcN-REV-inventory.json | verify INVENTORY.json');
  const localName = action === 'prepare'
    ? /^\.tools\/(research-history-pc[12]-[a-zA-Z0-9_-]+)-inventory\.json$/.exec(input)
    : null;
  if (action === 'prepare') assert(localName, 'Expected a versioned inventory path in .tools');

  const bytes = await readFile(input);
  const data = JSON.parse(bytes);
  checkCredentialIndicators(data);
  const { prepareReleaseHistory } = await import(pathToFileURL(resolve('packages/db/dist/v1-release-inventory.js')).href);
  const { inventory, history } = prepareReleaseHistory(data);
  assert(!inventory.source.syntheticOnly, 'Expected a real local inventory');

  const summary = {
    sha256: sha256(bytes),
    fingerprint: inventory.fingerprint,
    snapshotAt: inventory.source.request.snapshotAt,
    candidateMaps: inventory.source.candidates.length,
    eloHistoryMaps: history.maps.length,
  };

  if (localName) {
    const script = relative(process.cwd(), fileURLToPath(import.meta.url)).split(sep).join('/');
    const name = localName[1];
    const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10000 }).trim();
    summary.spec = `.tools/${name}-bundle.json`;
    const spec = {
      format: 'shared-research-bundle-v1',
      name: name + '.json',
      sourceCommit,
      command: ['node', script, 'verify', input],
      files: [
        { path: input, sha256: summary.sha256 },
        { path: script, sha256: sha256(await readFile(script)) },
      ],
    };
    await writeFile(summary.spec, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' });
  }
  console.log(JSON.stringify(summary));
} catch (error) {
  console.error('Research history check failed:', error.code ?? error.message);
  process.exitCode = 1;
}
