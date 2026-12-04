import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {prepareDl31Schedule,reviewDl31Schedule} from '../../tools/research/review-dl31-schedule.mjs';

const read = async file => JSON.parse(await readFile(new URL('../../tools/research/'+file,import.meta.url),'utf8'));
const proposal = await read('player-hero-dl31-main-event-proposal.json');
const policy = await read('player-hero-conditional-future-policy.json');
const digest = 'a'.repeat(64);
const start = '2027-01-20T11:00:00.000Z';
const organizer = {format:'dl31-organizer-schedule-review-v1',sourceUrl:'https://pro.eslgaming.com/dreamleague/',
  sourceSha256:digest,editionId:'700',firstScheduledAt:'2027-01-20T14:00:00+03:00',stages:[
    {id:'701',role:'main_group_stage',seriesByFormat:{2:100}},
    {id:'702',role:'main_playoffs',seriesByFormat:{3:1,5:1}},
  ]};
const stages = [['701','Group Stage'],['702','Playoffs'],['703','Qualifiers']]
  .map(([id,name]) => ({id,name,league_id:'4125',serie_id:'700'}));
const edition = {id:'700',tournaments:stages};
const prepare = (review = organizer, data = edition, sha = digest) => prepareDl31Schedule(proposal.scope,review,data,sha);
const row = (index,tournament_id,number_of_games) => ({
  id:String(index),tournament_id,number_of_games,league_id:4125,serie_id:700,videogame:{slug:'dota-2'},
  status:'not_started',scheduled_at:start,opponents:[],
});
function page(n) {
  return {body:n===1 ? Array.from({length:100}, (_,index) => row(index+1,701,2)) : [row(101,702,3),row(102,702,5)],
    page:{number:String(n),size:'100',total:'102',hasNext:n===1},fetchedAt:'2027-01-19T13:00:00.000Z'};
}
const reviewPages = (getPage = (_,n) => page(n), review = prepare()) =>
  reviewDl31Schedule(review,proposal.window,policy,getPage);

test('binds the reviewed stages to the selected edition and preserved organizer source', () => {
  assert.equal(prepare().editionId,'700');
  assert.throws(() => prepare(organizer,edition,'b'.repeat(64)),/organizer_source_digest_mismatch/);
  assert.throws(() => prepare({...organizer,stages:[organizer.stages[0]]}),/incomplete_reviewed_stages/);
  assert.throws(() => prepare({...organizer,stages:[organizer.stages[0],{...organizer.stages[1],id:'703'}]}),
    /ineligible_provider_stage/);
  assert.throws(() => prepare(organizer,{...edition,tournaments:[stages[0],{...stages[1],serie_id:'800'}]}),
    /ineligible_provider_stage/);
  assert.throws(() => prepare(organizer,{...edition,tournaments:[{...stages[0],name:'Playoffs'},stages[1]]}),
    /stage_role_disagrees/);
  assert.throws(() => prepare({...organizer,firstScheduledAt:'2027-01-20T11:00:00'}),/invalid_organizer_review/);
});

test('counts BO2 maps and best-of series across two complete pages', async () => {
  const result = await reviewPages((url,n) => {
    assert.equal(url.pathname,'/series/700/matches/upcoming');
    assert.equal(url.searchParams.get('page'),String(n));
    return page(n);
  });
  assert.equal(result.firstScheduledAt,start);
  assert.equal(result.plannedSeries,102);
  assert.deepEqual(result.plannedMaps,{min:205,max:208});
  assert.deepEqual(result.requiredPairedMaps,{atMin:164,atMax:167});
  assert.equal(result.sampleSizePossible,true);
  assert.equal(result.registrationPerformed,false);
});

test('refuses partial pages, repeated series, mixed stages, mismatched formats and first start', async () => {
  const changed = change => (_,n) => n === 1 ? page(n) : {...page(n),...change};
  await assert.rejects(reviewPages(changed({body:[row(101,702,3)]})),/length_mismatch/);
  await assert.rejects(reviewPages(changed({body:[row(1,702,3),row(102,702,5)]})),/duplicate_scheduled_series/);
  await assert.rejects(reviewPages(changed({body:[row(101,703,3),row(102,702,5)]})),/outside reviewed stage/);
  await assert.rejects(reviewPages(changed({body:[row(101,702,3),row(102,702,3)]})),/formats_disagree/);
  await assert.rejects(reviewPages(changed({fetchedAt:start})),/first_scheduled_start_reached/);
  await assert.rejects(reviewPages(changed({page:{...page(2).page,total:'103'}})),/does_not_cover_organizer_total/);
  await assert.rejects(reviewPages(undefined,prepare({...organizer,firstScheduledAt:'2027-01-20T10:00:00Z'})),
    /first_start_disagrees/);
});

const fixtures = [
  {slot:'Group A / 1',stageId:'701',scheduledAt:organizer.firstScheduledAt,bestOf:2,teamIds:['11','12']},
  {slot:'Group B / 1',stageId:'701',scheduledAt:organizer.firstScheduledAt,bestOf:2,teamIds:['13','14']},
  {slot:'Grand final',stageId:'702',scheduledAt:'2027-01-31T12:00:00Z',bestOf:5,teamIds:['15','16']},
];
const organizerV2 = {format:'dl31-organizer-schedule-review-v2',sourceUrl:organizer.sourceUrl,
  sourceSha256:digest,editionId:'700',stages:[{id:'701',role:'main_group_stage'},{id:'702',role:'main_playoffs'}],fixtures};
const fixtureRows = fixtures.map(({stageId,bestOf,teamIds,scheduledAt},index) => ({
  ...row(index+1,stageId,bestOf),scheduled_at:scheduledAt,
  opponents:teamIds.toReversed().map(id => ({type:'Team',opponent:{id}})),
}));
const compareFixtures = (body = fixtureRows, reviewedFixtures = fixtures) =>
  reviewPages(() => ({...page(1),body,page:{number:'1',size:'100',total:'3',hasNext:false}}),
    prepare({...organizerV2,fixtures:reviewedFixtures}));

test('matches slots with the same start by both opponents and normalizes timezone and side order', async () => {
  const report = await compareFixtures();
  assert.equal(report.status,'schedule_fixtures_match');
  assert.deepEqual(report.fixtureComparison.slots.map(({slot,candidateIds}) => [slot,candidateIds]),
    [['Group A / 1',['1']],['Group B / 1',['2']],['Grand final',['3']]]);
});

test('reports different opponents, shifted slots and ambiguous pairs despite identical totals per format', async () => {
  for (const change of [{opponents:fixtureRows[1].opponents},{scheduled_at:'2027-01-20T14:01:00+03:00'}]) {
    const report = await compareFixtures([{...fixtureRows[0],...change},...fixtureRows.slice(1)]);
    assert.equal(report.status,'schedule_fixtures_disagree');
    assert.equal(report.fixtureComparison.slots[0].status,'missing_provider_series');
    if (change.opponents) assert.equal(report.fixtureComparison.slots[1].status,'ambiguous_provider_series');
    else assert.deepEqual(report.fixtureComparison.unreferencedProviderSeries,['1']);
  }
});

test('keeps unresolved bracket positions pending and does not take known series from other slots', async () => {
  const reviewed = [fixtures[0],{...fixtures[1],teamIds:[]},fixtures[2]];
  const report = await compareFixtures([fixtureRows[0],{...fixtureRows[1],opponents:[]},fixtureRows[2]],reviewed);
  assert.equal(report.status,'schedule_fixtures_pending');
  assert.deepEqual(report.fixtureComparison.slots.map(({status,candidateIds}) => [status,candidateIds]),
    [['matched',['1']],['organizer_teams_pending',['2']],['matched',['3']]]);
  const pending = await compareFixtures([fixtureRows[0],{...fixtureRows[1],opponents:[]},fixtureRows[2]]);
  assert.equal(pending.fixtureComparison.slots[1].status,'provider_teams_pending');
});

test('rejects duplicate official slot labels and flags reuse of a provider series', async () => {
  assert.throws(() => prepare({...organizerV2,fixtures:[fixtures[0],fixtures[0],fixtures[2]]}),/duplicate_organizer_slot/);
  const report = await compareFixtures(fixtureRows,[fixtures[0],{...fixtures[0],slot:'Group A / 2'},fixtures[2]]);
  assert.equal(report.status,'schedule_fixtures_disagree');
  assert.deepEqual(report.fixtureComparison.slots.slice(0,2).map(row => row.status),
    ['shared_provider_series','shared_provider_series']);
  assert.deepEqual(report.fixtureComparison.unreferencedProviderSeries,['2']);
});
