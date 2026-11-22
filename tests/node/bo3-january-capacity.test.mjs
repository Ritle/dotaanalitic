import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {reviewSeriesRegistration} from '../../tools/research/review-series-registration.mjs';

const file = path => readFile(new URL('../../' + path, import.meta.url));
const audit = JSON.parse(await file('docs/evidence/s3-09-bo3-january-scope-followup.json'));
const plan = JSON.parse(await file('tools/research/bo3-direct-esl-registration-plan-r7.json'));
const policy = JSON.parse(await file('tools/research/series-validation-policy.json'));

test('qualifier IDs reconcile across both catalogue searches and the March control is an older edition', () => {
  const editions = new Map(audit.fullCatalogScans.map(s => [s.path, s]));
  for (const scan of audit.fullCatalogScans) {
    assert.equal(scan.pages.reduce((n, p) => n + p.count, 0), scan.total);
    for (const [index, page] of scan.pages.entries()) {
      assert.equal(Number(new URL(page.url).searchParams.get('page')), index + 1);
      assert(page.fetchedAt <= audit.asOf);
    }
  }
  const dream = editions.get('/leagues/4125/series').matchingEditions;
  const targeted = audit.windowQueries.find(q => new URL(q.pages[0].url).searchParams.has('filter[season]'));
  assert.equal(dream.length, 12);
  assert(dream.every(e => /qualifier/i.test(e.name) && e.until < plan.editions[0].windowStart));
  assert.deepEqual(dream.map(e => e.id).sort(), targeted.rows.map(e => e.id).sort());
  assert.deepEqual(editions.get('/leagues/4114/series').matchingEditions, []);
  assert.deepEqual(editions.get('/leagues/4108/series').matchingEditions.map(e => e.name), ['Wallachia season 9 2026']);
  const windows = audit.windowQueries.filter(q => [...new URL(q.pages[0].url).searchParams.keys()].some(k => k.startsWith('range[')));
  assert.equal(windows.length, 9);
  assert(windows.every(q => q.total === 0 && q.rows.length === 0));
  assert.deepEqual(audit.openDota.matches.map(m => [m.leagueid, m.name]), [[20359, 'DreamLeague Season 30 Qualifiers']]);
});

test('January capacity depends on group length and never enters the frozen registration plan', async () => {
  for (const [path, digest] of Object.entries(audit.sources)) assert.equal(sha(await file(path)), digest);
  assert.equal(plan.editions.find(e => e.name === 'DreamLeague Season 31').plannedBo3, null);
  const {format, scenarios} = audit.contingency;
  const groupMatches = format.groups * format.teamsPerGroup * (format.teamsPerGroup - 1) / 2;
  const upperMatches = format.upperBracketTeams - 1;
  // Each upper-bracket loser joins the lower bracket, which produces one finalist.
  const lowerMatches = format.lowerBracketTeams + upperMatches - 1;
  const playoffBo3 = upperMatches + lowerMatches;
  assert.equal(format.grandFinal, 'BO5');
  assert.equal(format.bracketReset, false);
  assert.equal(audit.contingency.playoffsBo3, playoffBo3);
  assert.deepEqual(scenarios.map(s => s.groupFormat), ['BO3', 'BO2']);
  for (const s of scenarios) {
    const january = playoffBo3 + (s.groupFormat === 'BO3' ? groupMatches : 0);
    assert.equal(s.januaryBo3, january);
    assert.equal(s.twoEditionTotal, plan.editions[0].plannedBo3 + january);
    const needed = Math.max(policy.evaluation.minimumSeriesPerFormat, Math.ceil(policy.evaluation.minimumCoverage * s.twoEditionTotal));
    assert.equal(s.minimumUsable, needed);
    assert.equal(s.shortAtFullCoverage, Math.max(0, needed - s.twoEditionTotal));
    assert.equal(s.maximumUnavailable, needed <= s.twoEditionTotal ? s.twoEditionTotal - needed : null);
  }
  const replay = () => reviewSeriesRegistration(plan, policy, audit.asOf);
  if (process.version !== 'v22.15.0' || process.platform !== 'win32' || process.arch !== 'x64') {
    await assert.rejects(replay(), /direct Elo replay requires/);
    return;
  }
  const result = await replay();
  for (const [key, value] of Object.entries(audit.currentReview)) assert.deepEqual(result[key], value);
});
