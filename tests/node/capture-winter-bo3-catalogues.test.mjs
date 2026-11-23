import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureWinterBo3Catalogues } from '../../tools/research/capture-winter-bo3-catalogues.mjs';
import { reviewWinterBo3Catalogues, winterBo3SourceUrls } from '../../tools/research/review-winter-bo3-catalogues.mjs';

const token = 'synthetic-quota-credential';
const season30 = '<p>Tournament dates: 2 - 13 December 2026 Swiss stage dates: 2 - 7 December Playoff dates: 8 - 13 December</p>' +
  '<p>6 swiss rounds with 24 teams All series are best-of-three</p>' +
  '<p>8 team double elimination bracket 4 teams start upper bracket, 4 teams start lower bracket ' +
  'series are best-of-three, except for grand final, which is best-of-five</p>';
const season31 = '<h2>DreamLeague Season 31</h2><p>Place Prize Money</p>' +
  '<p>Tournament dates: Jan 20 - 31 One Groupstage into Double Elimination Playoffs</p>' +
  '<h2>ESL Pro Tour Season 26/27 ESL One Europe</h2>';

function fixtures(pandaStatus = 200) {
  const requests = [], budgetEvents = [];
  const bodies = { valve: '{"infos":[]}', dreamleague30: season30, 'esl-season-calendar': season31, pandascore: '[]' };
  const deps = {
    pandaToken: token,
    pandaBudget: {
      async beforeRequest() { budgetEvents.push('claimed'); },
      async observe(...observed) { budgetEvents.push(observed); },
    },
    openDota: { async getLeagues() {
      requests.push('opendota');
      const rawBody = '[]';
      return { rawBody, source: { fetchedAt: new Date().toISOString(),
        payloadSha256: createHash('sha256').update(rawBody).digest('hex') } };
    } },
    fetcher: async (url, { headers, redirect }) => {
      const key = Object.keys(winterBo3SourceUrls).find(name => winterBo3SourceUrls[name] === url);
      assert(key && key !== 'opendota', 'unexpected request');
      requests.push(key);
      assert.equal(redirect, 'error');
      assert.equal(headers.Authorization, key === 'pandascore' ? 'Bearer ' + token : undefined);
      if (key !== 'pandascore') return new Response(bodies[key]);
      assert.deepEqual(budgetEvents, ['claimed']);
      return new Response(bodies[key], { status: pandaStatus, headers: {
        'x-page': '1', 'x-per-page': '100', 'x-total': '0', 'x-rate-limit-remaining': '7',
        ...(pandaStatus === 429 ? { 'retry-after': '4' } : {}),
      } });
    },
  };
  return { deps, requests, budgetEvents };
}

async function usingDirectory(done) {
  const dir = '.tools/winter-catalogue-test-' + randomUUID();
  try {
    await done(dir);
  } finally {
    const files = await readdir(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (files) {
      await Promise.all(files.map(file => unlink(join(dir, file))));
      await rmdir(dir);
    }
  }
}

test('refresh makes one request per source and saves an offline replay without credentials', async () => {
  const { deps, requests, budgetEvents } = fixtures();
  await usingDirectory(async dir => {
    const result = await captureWinterBo3Catalogues(dir, deps);
    assert.equal(result.status, 'reviewed');
    assert.deepEqual([...requests].sort(), Object.keys(winterBo3SourceUrls).sort());
    assert.deepEqual(budgetEvents, ['claimed', [200, null, 7]]);
    assert.equal(result.planned.total, 81);
    assert.equal(result.planned.fromVerifiedEditions, 0);
    assert(result.issues.includes('PROSPECTIVE_SCOPE_EXCLUDED_FROM_RELEASE'));
    const report = await readFile(join(dir, 'review.json'), 'utf8');
    assert.deepEqual(JSON.parse(report), await reviewWinterBo3Catalogues(dir));
    assert(!report.includes(token));
    await assert.rejects(captureWinterBo3Catalogues(dir, deps), { code: 'EEXIST' });
    assert.equal(requests.length, 5);
  });
});

test('PandaScore 429 preserves the partial capture and reports its retry interval', async () => {
  const { deps, requests, budgetEvents } = fixtures(429);
  await usingDirectory(async dir => {
    const result = await captureWinterBo3Catalogues(dir, deps);
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.failures, [{ source: 'pandascore', code: 'HTTP_429' }]);
    assert.deepEqual(budgetEvents, ['claimed', [429, 4000, 7]]);
    assert.equal(requests.filter(source => source === 'pandascore').length, 1);
    await assert.rejects(readFile(join(dir, 'review.json')), { code: 'ENOENT' });
    assert(!(await readFile(join(dir, 'sources.json'), 'utf8')).includes(token));
  });
});
