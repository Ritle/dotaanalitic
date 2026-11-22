import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {reviewSeriesRegistration} from '../../tools/research/review-series-registration.mjs';

const file = path => readFile(new URL('../../' + path, import.meta.url));
const read = async path => JSON.parse(await file(path));
const audit = await read('docs/evidence/s3-09-dreamleague-winter-binding-check.json');
const plan = await read('tools/research/bo3-direct-esl-registration-plan-r9.json');
const policy = await read('tools/research/series-validation-policy.json');

test('both winter catalogue searches distinguish qualifier IDs from the main events', async () => {
  for (const [path, digest] of Object.entries(audit.sources)) assert.equal(sha(await file(path)), digest);
  const format = await read('docs/evidence/s3-09-bo3-dl31-format-review.json');
  assert.equal(audit.organizer.pdfReceipt.sha256, format.organizer.rulebook.sha256);
  assert.equal(audit.organizer.groupSeriesBestOf, null);
  const [qualifiers, ...windows] = audit.pandaScore;
  assert.equal(new URL(qualifiers.pages[0].url).searchParams.get('filter[season]'), '30,31');
  assert.equal(qualifiers.total, 12);
  assert.equal(new Set(qualifiers.rows.map(r => r.id)).size, qualifiers.total);
  assert(qualifiers.rows.every(r => /Qualifier.*season 30/i.test(r.name) && r.until < plan.editions[0].windowStart));
  const expectedPaths = [];
  for (const prefix of ['/leagues/4125', '/dota2']) {
    for (const resource of ['series', 'tournaments', 'matches/upcoming']) expectedPaths.push(prefix + '/' + resource);
  }
  assert.deepEqual(windows.map(q => new URL(q.pages[0].url).pathname).sort(), expectedPaths.sort());
  for (const q of windows) {
    const [p] = q.pages;
    const url = new URL(p.url);
    const clock = url.pathname.endsWith('upcoming') ? 'scheduled_at' : 'begin_at';
    assert.equal(url.searchParams.get('range[' + clock + ']'), [plan.editions[0].windowStart, plan.editions[1].windowEnd].join(','));
    assert.equal(q.pages.length, 1);
    assert.equal(p.status, 200);
    assert(p.fetchedAt <= audit.asOf);
    assert.equal(q.total, 0);
    assert.equal(p.rows, 0);
    assert.deepEqual(q.rows, []);
  }
  assert.deepEqual(audit.openDota.matches.map(r => [r.leagueid, r.name]), [[20359, 'DreamLeague Season 30 Qualifiers']]);
});

test('winter and April planning scenarios reproduce the thresholds without adding January to r9', async () => {
  const january = await read('docs/evidence/s3-09-bo3-january-scope-followup.json');
  const [dec, jan, apr] = plan.editions;
  assert.equal(jan.plannedBo3, null);
  const expected = [];
  for (const {groupFormat, januaryBo3} of january.contingency.scenarios) {
    for (const editions of [[dec, jan], [dec, jan, apr], [jan, apr]]) {
      const total = editions.reduce((sum, e) => sum + (e === jan ? januaryBo3 : e.plannedBo3), 0);
      const minimumUsable = Math.max(policy.evaluation.minimumSeriesPerFormat, Math.ceil(policy.evaluation.minimumCoverage * total));
      expected.push({groupFormat, editions: editions.map(e => e.name), total, minimumUsable,
        additionalNeeded: Math.max(0, minimumUsable - total), maximumUnavailable: total < minimumUsable ? null : total - minimumUsable});
    }
  }
  assert.deepEqual(audit.scenarios, expected);
  if (process.version === 'v22.15.0' && process.platform === 'win32' && process.arch === 'x64') {
    const review = await reviewSeriesRegistration(plan, policy, audit.asOf);
    for (const [key, value] of Object.entries(audit.registration)) assert.deepEqual(review[key], value);
  }
});
