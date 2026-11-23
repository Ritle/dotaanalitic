import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { endpoints } from './review-dl30-swiss-stage.mjs';
import { reviewSeriesRegistration } from './review-series-registration.mjs';

const editionsUrl = new URL(endpoints.editions);
editionsUrl.searchParams.set('filter[season]', '30,31');
export const winterBo3SourceUrls = Object.freeze({
  valve: endpoints.valve,
  opendota: endpoints.opendota,
  pandascore: editionsUrl.href,
  dreamleague30: endpoints.calendar,
  'esl-season-calendar': 'https://pro.eslgaming.com/tour/2026/09/introducing-dotas-ept-season-26-27/',
});
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const validId = id => /^[1-9][0-9]{0,18}$/.test(String(id));
const seasonName = /\bdream\s*league\s*(?:(?:season|s)\s*)?(30|31)\b/i;
const excludedEvent = /qualif|division|play-in|tie[ -]?break/i;

async function readCapture(directory) {
  const manifest = JSON.parse(await readFile(join(directory, 'sources.json'), 'utf8'));
  assert.equal(manifest.format, 'winter-bo3-catalogue-capture-v1');
  assert.deepEqual(manifest.failures, [], 'missing source responses');
  const entries = await Promise.all(Object.entries(winterBo3SourceUrls).map(async ([key, url]) => {
    const source = manifest.sources[key];
    assert(source.url === url && source.httpStatus === 200 &&
      new Date(source.fetchedAt).toISOString() === source.fetchedAt, 'unexpected source: ' + key);
    const bytes = await readFile(join(directory, key + '.txt'));
    assert.equal(sha(bytes), source.sha256, 'source hash mismatch: ' + key);
    return [key, new TextDecoder('utf-8', { fatal: true }).decode(bytes)];
  }));
  return { bodies: Object.fromEntries(entries), sources: manifest.sources };
}

function text(html) {
  return html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&ndash;|&#8211;|[\u2013\u2014]/gi, '-').replace(/\s+/g, ' ').toLowerCase();
}

function readOrganizerFormat(bodies) {
  const dl30 = text(bodies.dreamleague30);
  assert.match(dl30, /tournament dates: 2 - 13 december 2026 swiss stage dates: 2 - 7 december playoff dates: 8 - 13 december/);
  assert.match(dl30, /six swiss rounds with 24 teams all series are best-of-three|6 swiss rounds with 24 teams all series are best-of-three/);
  assert.match(dl30, /8 team double elimination bracket 4 teams start upper bracket, 4 teams start lower bracket series are best-of-three, except for grand final, which is best-of-five/);
  const season31 = text(bodies['esl-season-calendar']).split('dreamleague season 31 place prize money')[1]
    ?.split('esl pro tour season 26/27 esl one europe')[0];
  assert(season31?.includes('tournament dates: jan 20 - 31 one groupstage into double elimination playoffs'),
    'check Season 31 format against the latest organizer page');
  assert(!/best.of.(?:two|three|five)|\bbo[235]\b/.test(season31), 'Season 31 series format needs review');

  const swiss = 24 / 2 * 6;
  const playoffs = 2 + 1 + 2 + 2 + 1 + 1;
  return [
    { season: '30', swiss, playoffs, grandFinalBo5: 1, plannedBo3: swiss + playoffs },
    { season: '31', swiss: null, playoffs: null, grandFinalBo5: null, plannedBo3: null },
  ];
}

function projectCatalogues({ bodies, sources }) {
  const valve = JSON.parse(bodies.valve).infos;
  const openDota = JSON.parse(bodies.opendota);
  const panda = JSON.parse(bodies.pandascore);
  assert([valve, openDota, panda].every(Array.isArray), 'catalogue must be an array');
  const { page } = sources.pandascore;
  assert(page.number === '1' && page.size === '100' && page.total === String(panda.length) &&
    page.hasNext === false && panda.length <= 100, 'incomplete PandaScore page');
  assert.equal(new Set(panda.map(row => String(row.id))).size, panda.length, 'duplicate PandaScore edition');

  function projectNative(rows, key) {
    return rows.flatMap(row => {
      const match = typeof row.name === 'string' && seasonName.exec(row.name);
      if (!match) return [];
      assert(validId(row[key]), 'invalid league ID');
      return [{ id: String(row[key]), name: row.name, season: match[1], qualifier: excludedEvent.test(row.name) }];
    });
  }
  return {
    valve: { total: valve.length, matching: projectNative(valve, 'league_id') },
    openDota: { total: openDota.length, matching: projectNative(openDota, 'leagueid') },
    pandaScore: { total: panda.length, matching: panda.map(row => {
      assert(validId(row.id) && String(row.league_id) === '4125' && ['30', '31'].includes(String(row.season)),
        'unexpected PandaScore edition');
      assert(Array.isArray(row.tournaments) && row.tournaments.every(stage => validId(stage.id) &&
        String(stage.serie_id) === String(row.id) && String(stage.league_id) === '4125'), 'invalid stage binding');
      return { id: String(row.id), season: String(row.season), year: row.year, name: row.full_name,
        qualifier: excludedEvent.test([row.name, row.full_name, row.slug].join(' ')),
        stages: row.tournaments.map(stage => ({ id: String(stage.id), name: stage.name, from: stage.begin_at ?? null })) };
    }) },
  };
}

export async function reviewWinterBo3Catalogues(directory) {
  const capture = await readCapture(directory);
  const catalogues = projectCatalogues(capture);
  const formats = readOrganizerFormat(capture.bodies);
  const asOf = Object.values(capture.sources).map(source => source.fetchedAt).sort().at(-1);
  const planPath = new URL('./series-bo3-esl-winter-plan-r2.json', import.meta.url);
  const policyPath = new URL('./series-validation-policy.json', import.meta.url);
  const [planBytes, policyBytes] = await Promise.all([readFile(planPath), readFile(policyPath)]);
  const plan = JSON.parse(planBytes), policy = JSON.parse(policyBytes);
  assert.equal(plan.editions.length, formats.length, 'unexpected winter plan');
  const scenario = { ...plan, editions: plan.editions.map((edition, index) => {
    assert(edition.name.endsWith(' ' + formats[index].season) && edition.binding === null, 'review edition binding before planning');
    return { ...edition, plannedBo3: formats[index].plannedBo3 };
  }) };
  const reviewed = await reviewSeriesRegistration(scenario, policy, asOf);
  return { format: 'winter-bo3-catalogue-review-v1', asOf, sources: capture.sources,
    planSha256: sha(planBytes), policySha256: sha(policyBytes), formats, catalogues,
    mainCandidates: Object.fromEntries(Object.entries(catalogues).map(([name, { matching }]) =>
      [name, matching.filter(row => !row.qualifier)])),
    planned: reviewed.plannedBo3, preparationDeadline: reviewed.reviewBefore, issues: reviewed.registrationIssues,
    additionalIfAllEligible: Math.max(0, reviewed.plannedBo3.minimumEligible - reviewed.plannedBo3.total),
    extraAtCoverageFloor: reviewed.capacity.extraPlannedToTarget,
    registrationPerformed: false };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [directory, ...extra] = process.argv.slice(2);
    assert(directory && !extra.length, 'Usage: review-winter-bo3-catalogues CAPTURE_DIRECTORY');
    console.log(JSON.stringify(await reviewWinterBo3Catalogues(directory), null, 2));
  } catch (error) {
    console.error('Winter BO3 catalogue review failed:', error.code === 'ERR_ASSERTION' ? error.message.split('\n')[0] : error.code ?? error.name);
    process.exitCode = 1;
  }
}
