import {expect, test} from 'vitest';
import {selectBo3Series, type Bo3SelectionInput, type LocalSeriesCandidate} from '../src/modules/scenarios/bo3-series-selection';

// Synthetic identities and times. The two fixtures can involve the same team pair.
const period = {startMs: 1000, endMs: 4000};
const candidate: LocalSeriesCandidate = {
  seriesId: '9007199254740993', scopeId: 'stage-1', teams: ['20', '10'], bestOf: 3, period
};
const rival = {...candidate, seriesId: '9007199254740994'};
const fixture = {providerMatchId: '101', scopeId: 'stage-1', teams: ['10', '20'] as const, period};
const coverage = {...fixture, evidenceRef: 'synthetic:all-series', seriesIds: [candidate.seriesId]};
const input: Bo3SelectionInput = {fixture, candidates: [candidate], coverage, bindings: []};
const link = {providerMatchId: '101', seriesId: candidate.seriesId, source: 'direct' as const};
const selected = {status: 'selected', seriesId: candidate.seriesId};
const run = (change: Partial<Bo3SelectionInput>) => selectBo3Series({...input, ...change});

test.each([[2, 0], [2, 1], [0, 2]])('selection ignores the reported score %i:%i and respects reversed organisations', (a, b) => {
  const scored = {...fixture, scoreA: a, scoreB: b};
  expect(run({fixture: scored})).toMatchObject(selected);
});

test('ambiguous rematches cannot be resolved by score or candidate order', () => {
  const first = {...candidate, scoreA: 2}, second = {...rival, scoreA: 0};
  for (const candidates of [[first, second], [second, first]]) {
    expect(run({candidates, coverage: {...coverage, seriesIds: candidates.map(c => c.seriesId)}}))
      .toMatchObject({reason: 'AMBIGUOUS_SERIES'});
  }
});

test.each([{period: null}, {period: {startMs: 0, endMs: NaN}}, {bestOf: null},
  {scopeId: null}, {teams: ['20', null] as const}])('unknown evidence keeps a rival in contention: %o', change => {
  expect(run({candidates: [candidate, {...rival, ...change}], coverage: {...coverage, seriesIds: [candidate.seriesId, rival.seriesId]}}))
    .toMatchObject({reason: 'AMBIGUOUS_SERIES'});
  expect(run({candidates: [{...candidate, ...change}]})).toMatchObject({reason: 'CANDIDATE_INCOMPLETE'});
});

test.each([{scopeId: 'other-stage'}, {bestOf: 5}, {teams: ['30', null] as const},
  {period: {startMs: 4000, endMs: 5000}}])('verified disagreement rules out a rival: %o', change => {
  expect(run({candidates: [candidate, {...rival, ...change}], coverage: {...coverage, seriesIds: [candidate.seriesId, rival.seriesId]}}))
    .toMatchObject(selected);
});

test.each([null, {...coverage, period: {startMs: 1100, endMs: 4000}}, {...coverage, scopeId: 'other-stage'},
  {...coverage, teams: ['10', '30'] as const}, {...coverage, evidenceRef: ' '},
  {...coverage, seriesIds: [candidate.seriesId, rival.seriesId]}, {...coverage, seriesIds: []}])
('a lone local row cannot stand in for complete scoped coverage', incomplete => {
  expect(run({coverage: incomplete})).toMatchObject({reason: 'SEARCH_INCOMPLETE'});
});

test('complete empty inventory and missing team or stage mapping have distinct reasons', () => {
  expect(run({coverage: {...coverage, seriesIds: []}, candidates: []})).toMatchObject({reason: 'NO_MATCHING_SERIES'});
  expect(run({fixture: {...fixture, teams: ['10', null]}})).toMatchObject({reason: 'TEAM_MAPPING_MISSING'});
  expect(run({fixture: {...fixture, scopeId: null}})).toMatchObject({reason: 'SCOPE_MAPPING_MISSING'});
});

test('an accepted direct link disambiguates rematches and still checks local evidence', () => {
  const direct = {coverage: null, bindings: [link], candidates: [candidate, rival]};
  expect(run(direct)).toMatchObject({...selected, basis: 'direct'});
  expect(run({...direct, candidates: [rival]})).toMatchObject({reason: 'CANDIDATE_INCOMPLETE'});
  expect(run({...direct, candidates: [{...candidate, bestOf: 1}]})).toMatchObject({reason: 'BINDING_CONFLICT'});
  expect(run({...direct, candidates: [{...candidate, period: null}]})).toMatchObject({reason: 'CANDIDATE_INCOMPLETE'});
});

test('accepted links must agree in both directions, including the old first-map link', () => {
  const legacy = {...link, source: 'first_map' as const};
  expect(run({bindings: [legacy, link, link]})).toMatchObject(selected);
  for (const bindings of [[link, {...legacy, seriesId: rival.seriesId}], [{...link, providerMatchId: '102'}],
    [{...legacy, seriesId: rival.seriesId}], [link, {...link, seriesId: rival.seriesId}]]) {
    expect(run({bindings})).toMatchObject({reason: 'BINDING_CONFLICT'});
  }
});

test('two local records for one native series ID cannot be silently collapsed', () => {
  expect(run({candidates: [candidate, {...candidate, bestOf: 1}]})).toMatchObject({reason: 'CANDIDATE_CONFLICT'});
});
