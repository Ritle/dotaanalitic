import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {CatalogIdSchema as id} from '../../packages/contracts/dist/catalog.js';
import {projectSchedule} from './collect-series-upcoming-stages.mjs';
import {countUpcomingFormats, upcomingScheduleUrl} from './review-series-upcoming-stages.mjs';

const {z} = createRequire(new URL('../../packages/contracts/package.json',import.meta.url))('zod');
const format = z.enum(['1','2','3','5','7']);
const count = z.number().int().positive().safe();
const reviewFields = {
  sourceUrl:z.url(),
  sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),
  editionId:id,
};
const zonedTime = z.iso.datetime({offset:true});
const stageBinding = z.object({id,role:z.enum(['main_group_stage','main_playoffs'])}).strict();
const reviewSchema = z.discriminatedUnion('format',[
  z.object({
    ...reviewFields,
    format:z.literal('dl31-organizer-schedule-review-v1'),
    firstScheduledAt:zonedTime,
    stages:z.array(stageBinding.extend({seriesByFormat:z.partialRecord(format,count)})).nonempty(),
  }).strict(),
  z.object({
    ...reviewFields,
    format:z.literal('dl31-organizer-schedule-review-v2'),
    stages:z.array(stageBinding).nonempty(),
    fixtures:z.array(z.object({
      slot:z.string().trim().min(1).max(160),
      stageId:id,
      scheduledAt:zonedTime,
      bestOf:z.literal([1,2,3,5,7]),
      teamIds:z.array(id).max(2).refine(ids => new Set(ids).size === ids.length),
    }).strict()).nonempty(),
  }).strict(),
]);

function normalizeOrganizerFixtures(review, stageIds) {
  const slots = new Set(review.fixtures.map(row => row.slot));
  assert(slots.size === review.fixtures.length,'duplicate_organizer_slot');
  const fixtures = review.fixtures.map(row => {
    assert(stageIds.has(row.stageId),'organizer_slot_outside_reviewed_stages');
    return {...row,scheduledAt:new Date(row.scheduledAt).toISOString()};
  });
  const byStage = Map.groupBy(fixtures,row => row.stageId);
  const stages = review.stages.map(stage => ({
    ...stage,seriesByFormat:countUpcomingFormats(byStage.get(stage.id) ?? []),
  }));
  const firstScheduledAt = fixtures.map(row => row.scheduledAt).sort()[0];
  return {...review,fixtures,stages,firstScheduledAt};
}

export function prepareDl31Schedule(scope, reviewInput, edition, sourceSha256) {
  const parsed = reviewSchema.safeParse(reviewInput);
  assert(parsed.success,'invalid_organizer_review');
  const input = parsed.data;
  const url = new URL(input.sourceUrl);
  const editionId = id.parse(String(edition.id));
  assert(url.protocol === 'https:' && ['pro.eslgaming.com','www.esl-one.com'].includes(url.hostname) &&
    !url.username && !url.password && !url.port, 'unexpected_organizer_source');
  assert.equal(input.sourceSha256,sourceSha256,'organizer_source_digest_mismatch');
  assert.equal(input.editionId,editionId,'review_edition_mismatch');
  assert(Array.isArray(edition.tournaments),'provider_stages_unavailable');
  const stageIds = new Set(input.stages.map(stage => stage.id));
  assert(stageIds.size === input.stages.length,'duplicate_reviewed_stage');
  const review = input.format === 'dl31-organizer-schedule-review-v2' ? normalizeOrganizerFixtures(input,stageIds) : input;
  assert(scope.stages.every(role => review.stages.some(stage => stage.role === role)), 'incomplete_reviewed_stages');
  for (const stage of review.stages) {
    const matches = edition.tournaments.filter(row => String(row.id) === stage.id);
    assert(matches.length === 1,'stage_not_in_edition');
    const provider = matches[0];
    assert(String(provider.serie_id) === editionId && String(provider.league_id) === '4125' &&
      typeof provider.name === 'string' && provider.name.trim() &&
      !/qualif|division|exhibit/i.test([provider.name,provider.slug].join(' ')), 'ineligible_provider_stage');
    const conflictingName = stage.role === 'main_group_stage' ? /\bplay[ -]?offs?\b/i : /\bgroups?\b/i;
    assert(!conflictingName.test(provider.name),'stage_role_disagrees');
    assert(Object.keys(stage.seriesByFormat).length,'missing_reviewed_formats');
  }
  return review;
}

function compareFixtures(fixtures, rows) {
  const slotKey = row => JSON.stringify([row.stageId,row.scheduledAt,row.bestOf]);
  const rowsBySlot = Map.groupBy(rows.values(),slotKey);
  const exactClaims = new Map();
  const compared = fixtures.map(fixture => {
    const candidates = (rowsBySlot.get(slotKey(fixture)) ?? []).filter(row => {
      const [fewer,more] = row.teamIds.length < fixture.teamIds.length
        ? [row.teamIds,fixture.teamIds] : [fixture.teamIds,row.teamIds];
      return fewer.every(teamId => more.includes(teamId));
    });
    const exact = fixture.teamIds.length === 2 ? candidates.filter(row => row.teamIds.length === 2) : [];
    let status;
    if (!candidates.length) status = 'missing_provider_series';
    else if (fixture.teamIds.length < 2) status = 'organizer_teams_pending';
    else if (exact.length > 1) status = 'ambiguous_provider_series';
    else if (!exact.length) status = 'provider_teams_pending';
    else status = 'matched';
    for (const {matchId} of exact) exactClaims.set(matchId,(exactClaims.get(matchId) ?? 0)+1);
    const candidateIds = (exact.length ? exact : candidates).map(row => row.matchId);
    return {slot:fixture.slot,stageId:fixture.stageId,scheduledAt:fixture.scheduledAt,bestOf:fixture.bestOf,
      teamIds:fixture.teamIds,candidateIds,status};
  });
  const confirmedIds = new Set();
  for (const fixture of compared) {
    if (fixture.status !== 'matched') continue;
    const [matchId] = fixture.candidateIds;
    if (exactClaims.get(matchId) > 1) fixture.status = 'shared_provider_series';
    else confirmedIds.add(matchId);
  }
  for (const fixture of compared) {
    if (fixture.status !== 'organizer_teams_pending') continue;
    fixture.candidateIds = fixture.candidateIds.filter(id => !confirmedIds.has(id));
    if (!fixture.candidateIds.length) fixture.status = 'missing_provider_series';
  }
  const referenced = new Set(compared.flatMap(row => row.candidateIds));
  const unreferencedProviderSeries = [...rows.keys()].filter(id => !referenced.has(id));
  const disagrees = unreferencedProviderSeries.length > 0 || compared.some(row =>
    ['missing_provider_series','ambiguous_provider_series','shared_provider_series'].includes(row.status));
  const status = disagrees ? 'schedule_fixtures_disagree'
    : compared.every(row => row.status === 'matched') ? 'schedule_fixtures_match' : 'schedule_fixtures_pending';
  return {status,slots:compared,unreferencedProviderSeries};
}

export async function reviewDl31Schedule(review, window, policy, loadPage) {
  const plannedSeries = review.stages.reduce((total,stage) =>
    total + Object.values(stage.seriesByFormat).reduce((sum,count) => sum + count,0),0);
  assert(Number.isSafeInteger(plannedSeries),'invalid_planned_series');
  const scheduledAt = Date.parse(review.firstScheduledAt);
  assert(scheduledAt >= Date.parse(window.fromInclusive) && scheduledAt < Date.parse(window.untilExclusive),
    'official_start_outside_window');
  const scope = {leagueId:'4125',editionId:review.editionId,stages:review.stages,
    windowStart:window.fromInclusive,windowEnd:window.untilExclusive};
  const pageSize = 100;
  const rows = new Map();
  for (let n = 1; n <= Math.ceil(plannedSeries/pageSize); n++) {
    const url = upcomingScheduleUrl(review.editionId);
    url.searchParams.set('page',String(n));
    const {body, page, fetchedAt} = await loadPage(url,n);
    const fetched = Date.parse(fetchedAt);
    assert(fetched < scheduledAt, 'first_scheduled_start_reached');
    assert(page.number === String(n) && page.size === String(pageSize) &&
      page.total === String(plannedSeries) && page.hasNext === (n*pageSize < plannedSeries),
    'schedule_page_does_not_cover_organizer_total');
    const projected = projectSchedule(body,scope,null,fetched);
    assert.equal(projected.length,Math.min(pageSize,plannedSeries-(n-1)*pageSize),'schedule_page_length_mismatch');
    for (const row of projected) {
      assert(!rows.has(row.matchId),'duplicate_scheduled_series');
      rows.set(row.matchId,row);
    }
  }
  const byStage = Map.groupBy(rows.values(), row => row.stageId);
  for (const stage of review.stages) {
    const observed = countUpcomingFormats(byStage.get(stage.id) ?? []);
    assert(Object.keys(observed).length === Object.keys(stage.seriesByFormat).length &&
      Object.entries(observed).every(([format,value]) => stage.seriesByFormat[format] === value),'stage_formats_disagree');
  }
  const firstScheduledAt = [...rows.values()].map(row => row.scheduledAt).sort()[0];
  assert.equal(Date.parse(firstScheduledAt),scheduledAt,'first_start_disagrees');

  let minMaps = 0, maxMaps = 0;
  for (const {bestOf} of rows.values()) {
    minMaps += bestOf === 2 ? 2 : Math.floor(bestOf/2)+1;
    maxMaps += bestOf;
  }
  const floors = policy.evaluation.sampleFloors;
  const minPaired = maps => Math.max(floors.developmentTestMaps,Math.ceil(maps*policy.evaluation.criteria.pairedCoverageMinimum));
  const fixtureComparison = review.fixtures ? compareFixtures(review.fixtures,rows) : undefined;
  return {status:fixtureComparison?.status ?? 'schedule_counts_match',fixtureComparison,
    firstScheduledAt,plannedSeries,plannedMaps:{min:minMaps,max:maxMaps},
    requiredPairedMaps:{atMin:minPaired(minMaps),atMax:minPaired(maxMaps)},
    sampleSizePossible:plannedSeries >= floors.developmentTestSeries && maxMaps >= floors.developmentTestMaps,
    stages:review.stages,series:[...rows.values()],registrationPerformed:false};
}
