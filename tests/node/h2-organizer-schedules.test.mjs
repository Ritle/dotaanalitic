import test from 'node:test';
import assert from 'node:assert/strict';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {compareOrganizerSchedules} from '../../tools/research/compare-h2-organizer-schedules.mjs';
import {jointRehearsalFixture} from '../fixtures/h2-joint-registration.mjs';

function fixture() {
  const {watch,organizers} = jointRehearsalFixture();
  const documents = {};
  watch.dl31EditionCrosschecked = '22';
  organizers.forEach(({key,observedAt},i) => {
    const editionId = i ? '22' : '11', stageId = i ? '122' : '111';
    const provider = watch.reviews[i];
    provider.stages = [{id:stageId,editionId,leagueId:i ? '4125' : '88'}];
    for (const slot of provider.slots) Object.assign(slot,{stageId,editionId,teamIds:['1','2']});
    const stages = [{id:stageId,role:'main_group_stage'}];
    if (i) {
      provider.slots.at(-1).stageId='123';
      provider.stages.push({id:'123',editionId,leagueId:'4125'});
      stages.push({id:'123',role:'main_playoffs'});
    }
    const fixtures = provider.slots.map(({matchId,scheduledAt,stageId,bestOf,teamIds}) =>
      ({slot:'S'+matchId,stageId,scheduledAt,bestOf,teamIds:[...teamIds].reverse()}));
    const bytes = Buffer.from('synthetic '+key);
    documents[key] = {bytes,review:{key,observedAt,editionId,stages,fixtures,sourceSha256:sha(bytes),tier1Reviewed:true,
      publication:'complete_main_event',url:i ? 'https://pro.eslgaming.com/test' : 'https://fissure.pro/test'}};
  });
  return {watch,documents};
}
const run = ({watch,documents}) => compareOrganizerSchedules(watch,documents,Date.parse(watch.checkedAt)+1000);
const first = 'fissure-2027-january';

test('both organizer schedules agree on the earliest slot including timezone offsets',() => {
  const input = fixture();
  input.documents[first].review.fixtures[0].scheduledAt = '2027-01-09T15:00:00+03:00';
  assert.equal(run(input).earliestCorroboratedStart,'2027-01-09T12:00:00.000Z');
});
test('partial publication, calendar only and missing document have no joint start',() => {
  for (const status of ['partial','dates_only','awaiting_organizer_document']) {
    const input = fixture();
    if (status === 'awaiting_organizer_document') delete input.documents[first];
    else input.documents[first].review.publication = status;
    const report = run(input);
    assert.equal(report.earliestCorroboratedStart,null);
    assert.equal(report.editions[0].status,status);
  }
});
test('moved times, missing series and additional series disagree',() => {
  for (const mutate of [rows=>rows.pop(),rows=>rows[0].scheduledAt = '2027-01-09T18:15:00Z',
    rows=>rows.push({...rows[0],slot:'extra'})]) {
    const input = fixture();
    mutate(input.documents[first].review.fixtures);
    assert.equal(run(input).editions[0].status,'schedule_disagrees');
    assert.equal(run(input).earliestCorroboratedStart,null);
  }
});
test('parallel pending fixtures require a possible distinct provider match per fixture',() => {
  const input = fixture();
  const rows = input.documents[first].review.fixtures, slots = input.watch.reviews[0].slots;
  slots[1].scheduledAt = rows[1].scheduledAt = rows[0].scheduledAt;
  slots[1].teamIds = ['3','4'];
  rows[0].teamIds = [];
  assert.equal(run(input).editions[0].status,'times_match_teams_pending');
  rows[0].teamIds = ['1'];
  assert.equal(run(input).editions[0].status,'schedule_disagrees');
});
test('altered source, wrong publisher, future observation and wrong edition are rejected',() => {
  for (const mutate of [d=>d.bytes = Buffer.from('changed'),d=>d.review.url = 'https://example.com/',
    d=>d.review.observedAt = '2027-01-12T00:00:00Z',d=>d.review.editionId='99']) {
    const input = fixture();
    mutate(input.documents[first]);
    assert.throws(()=>run(input));
  }
});

test('complete DL31 requires both main stages even when both calendars omit the playoffs',() => {
  const input = fixture();
  const review = input.documents['dreamleague-31'].review;
  review.fixtures.pop();
  review.stages.pop();
  input.watch.reviews[1].slots.pop();
  input.watch.reviews[1].stages.pop();
  assert.equal(run(input).editions[1].status,'incomplete_main_stages');
});

test('stale provider or reached earliest start clears the joint cutoff',() => {
  const {watch,documents} = fixture();
  const later = now => compareOrganizerSchedules(watch,documents,Date.parse(now));
  assert.equal(later('2027-01-08T23:59:00Z').earliestCorroboratedStart,null);
  assert.equal(later('2027-01-09T12:00:00Z').editions[0].status,'earliest_series_reached');
});
