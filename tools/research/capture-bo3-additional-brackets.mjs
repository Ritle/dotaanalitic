import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDatabase, PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/opendota/client.js';
import {DurablePandaScoreBudget} from '../../apps/api/dist/modules/upcoming/service.js';
import {sharedExposure} from './shared-exposure.mjs';

// The four editions were selected in the 23 November metadata screen.
const editions = [
  ['18660', '9832', 'CIS Battle 3'], ['19656', '10576', '1win Essence I'],
  ['18666', '9758', 'CCT S2 Series 5'], ['18955', '9838', 'CCT S2 Series 6']
];
const directory = process.argv[2];
assert(directory && process.env.PANDASCORE_API_TOKEN && process.env.DATABASE_URL);
await mkdir(directory);
const db = createDatabase(process.env.DATABASE_URL);
const budget = new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db));
const save = (name, data) => writeFile(join(directory, name), JSON.stringify(data) + '\n', {flag:'wx'});
async function page(edition, resource, project) {
  const url = new URL('https://api.pandascore.co/dota2/' + resource);
  url.search = new URLSearchParams({'filter[serie_id]':edition, sort:'id', per_page:'100', page:'1'});
  await budget.beforeRequest();
  const response = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(30000),
    headers:{Authorization:'Bearer ' + process.env.PANDASCORE_API_TOKEN}});
  const remaining = response.headers.get('x-rate-limit-remaining');
  await budget.observe(response.status, retryAfterMilliseconds(response.headers.get('retry-after'), Date.now()),
    remaining !== null && /^\d+$/.test(remaining) ? Number(remaining) : null);
  assert.equal(response.status, 200, resource + ' HTTP ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  const rows = JSON.parse(bytes);
  const total = response.headers.get('x-total');
  assert(total !== null && /^\d+$/.test(total) && rows.length > 0 && rows.length === Number(total)
    && rows.length <= 100 && !/rel="?next\b/i.test(response.headers.get('link') ?? ''), 'Incomplete edition page');
  assert(rows.every(r => String(r.serie_id) === edition));
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length);
  return {url:url.href, fetchedAt:new Date().toISOString(), total:Number(total),
    rawSha256:createHash('sha256').update(bytes).digest('hex'), rows:rows.map(project)};
}
try {
  const registry = await sharedExposure(process.env.RESEARCH_DATABASE_URL);
  await save('registry.json', registry);
  for (const [leagueId, edition, name] of editions) {
    const stages = await page(edition, 'tournaments', r => ({id:r.id, name:r.name, tier:r.tier ?? null}));
    const meetings = await page(edition, 'matches', r => ({
      id:r.id, editionName:r.serie.full_name, leagueName:r.league.name, stage:r.tournament_id,
      format:r.number_of_games, status:r.status, forfeit:r.forfeit ?? null,
      beginAt:r.begin_at, endAt:r.end_at,
      games:r.games.map(g => ({position:g.position, status:g.status, forfeit:g.forfeit ?? null,
        beginAt:g.begin_at, endAt:g.end_at, nativeId:g.dota_match_id ?? g.steam_match_id ?? null}))
    }));
    await save(edition + '.json', {leagueId, edition, name, stages, meetings});
    console.log(name, stages.total, meetings.total);
  }
} finally { await db.destroy(); }
