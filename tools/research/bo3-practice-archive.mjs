import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {pinned, sha} from './research-inputs.mjs';

export async function archiveRows(root, include) {
  const capture = join(root,'capture');
  const manifest = await pinned(join(capture,'manifest.json'),
    '55465b35ee0ef01fd694a1d928f95ce8717b0abe6007e9276a2e0587e38c8060');
  const rows = new Map();
  for (const [file, ref] of Object.entries(manifest.files)) {
    if (!file.startsWith('.tools/bo3-history-pages/') || !file.endsWith('.gz')) continue;
    const bytes = await readFile(join(capture,file));
    assert.equal(sha(bytes), ref.sha256);
    const page = JSON.parse(gunzipSync(bytes));
    assert.equal(sha(page.content), page.payloadSha256);
    for (const row of JSON.parse(page.content).rows) {
      if (!include(row)) continue;
      assert(['professional','premium'].includes(row.tier) && row.lobby_type === 1);
      if (rows.has(row.match_id)) assert.deepEqual(rows.get(row.match_id), row);
      rows.set(row.match_id,row);
    }
  }
  return rows;
}
