import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDatabase, PandaScoreQuotaRepository } from '../../packages/db/dist/index.js';
import { OpenDotaClient, PostgresProviderBudget, DurablePandaScoreBudget } from '../../packages/ingestion/dist/index.js';
import { requestSource } from './clock-source-http.mjs';
export { requestSource };
import { reviewWinterBo3Catalogues, winterBo3SourceUrls } from './review-winter-bo3-catalogues.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';


export async function captureWinterBo3Catalogues(directory, { pandaToken, pandaBudget, openDota, fetcher = fetch }) {
  assert(/^\.tools\/[a-zA-Z0-9][a-zA-Z0-9_-]+$/.test(directory), 'expected a new directory under .tools');
  assert(pandaToken && pandaBudget, 'PandaScore token and request budget required');
  await mkdir(directory);
  const keys = Object.keys(winterBo3SourceUrls);
  const results = await Promise.allSettled(keys.map(async key => {
    const url = winterBo3SourceUrls[key];
    let data;
    if (key === 'opendota') {
      const observation = await openDota.getLeagues();
      assert.equal(sha(observation.rawBody), observation.source.payloadSha256, 'OpenDota source hash mismatch');
      data = { bytes: Buffer.from(observation.rawBody), fetchedAt: observation.source.fetchedAt };
    } else {
      const panda = key === 'pandascore';
      data = await requestSource(url, fetcher, panda ? { Authorization: 'Bearer ' + pandaToken } : {}, panda ? pandaBudget : undefined);
    }
    await writeFile(join(directory, key + '.txt'), data.bytes, { flag: 'wx' });
    return [key, { url, httpStatus: 200, fetchedAt: data.fetchedAt, page: data.page, sha256: sha(data.bytes) }];
  }));
  const sources = Object.fromEntries(results.filter(result => result.status === 'fulfilled').map(result => result.value));
  const failures = results.flatMap((result, index) => result.status === 'rejected' ?
    [{ source: keys[index], code: /^[a-zA-Z0-9_]{1,80}$/.test(result.reason?.code ?? '') ? result.reason.code : 'SOURCE_CAPTURE_FAILED' }] : []);
  const manifest = { format: 'winter-bo3-catalogue-capture-v1', sources, failures };
  await writeFile(join(directory, 'sources.json'), json(manifest), { flag: 'wx' });
  if (failures.length) return { directory, status: 'partial', sources, failures };
  const report = await reviewWinterBo3Catalogues(directory);
  await writeFile(join(directory, 'review.json'), json(report), { flag: 'wx' });
  return { directory, status: 'reviewed', asOf: report.asOf, mainCandidates: report.mainCandidates,
    planned: report.planned, issues: report.issues };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let db;
  try {
    const [directory, ...extra] = process.argv.slice(2);
    assert(directory && !extra.length, 'Usage: capture-winter-bo3-catalogues .tools/NEW_DIRECTORY');
    const url = new URL(process.env.DATABASE_URL);
    assert(['127.0.0.1', 'localhost'].includes(url.hostname), 'local quota database required');
    db = createDatabase(process.env.DATABASE_URL);
    const limits = { rpm: Number(process.env.OPENDOTA_RPM_BUDGET ?? 45),
      daily: Number(process.env.OPENDOTA_DAILY_BUDGET ?? 2000), monthly: Number(process.env.OPENDOTA_MONTHLY_BUDGET ?? 45000) };
    const openDota = new OpenDotaClient({ attempts: 1, maxRequests: 1, timeoutMs: 25000, apiKey: process.env.OPENDOTA_API_KEY },
      { budget: new PostgresProviderBudget(db, limits) });
    const pandaBudget = new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db));
    const result = await captureWinterBo3Catalogues(directory, {
      pandaToken: process.env.PANDASCORE_API_TOKEN?.trim(), pandaBudget, openDota,
    });
    console.log(json(result));
    if (result.status === 'partial') process.exitCode = 1;
  } catch (error) {
    console.error('Winter BO3 capture failed:', error.code ?? error.name);
    process.exitCode = 1;
  } finally {
    await db?.destroy();
  }
}
