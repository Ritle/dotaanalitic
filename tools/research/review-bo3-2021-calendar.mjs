import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {parallelBindings} from './review-bo3-2023-schedule.mjs';
import {bindSeries} from './review-bo3-remaining-metadata.mjs';

const inputSha256 = '2b7ac346f16ae345a89c4cdeeb6ad16cdc2ca141f62522ffb3a08487e1c429a9';
// Six main events from Liquipedia's annual Tier 1 table. Exclude qualifiers sharing a league ID.
const events = [
  ['12906','3408','Singapore Major',[5631,5632,5633]],
  ['12964','3628','WePlay AniMajor',[6096,6097,6098]],
  ['13228','3697','ESL One Summer',[6241]],
  ['13404','3851','ESL One Fall',[6527,6528,6529]],
  ['13503','3906','OGA Dota PIT Invitational',[6642]],
  ['13256','4012','The International 2021',[6866,6867,6868]]
];
// A search snippet showed placements in these editions. Hold until their implications are resolved.
const placementReview = new Set(['12964','13404','13503','13256']);
// Matches whose outcome or elimination was identifiable in that snippet by participant/date.
const disclosedFixtures = [
  ['12964','2021-06-13','Evil Geniuses','593777'],
  ['13503','2021-09-08','Team Spirit','605283'],
  ['13256','2021-10-15',null,'609181']
];

export function membership(maps, grid) {
  const ids = maps.map(m => m.match_id);
  if (ids.length < 2 || ids.length > 3 || new Set(ids).size !== ids.length ||
      !maps.every(m => m.series_type === 1 && m.series_id === maps[0].series_id)) return 'unresolved';
  const result = bindSeries(ids, grid);
  if (result.issues.length === 0 && result.nodes[0].seriesId === maps[0].series_id) return 'verified_node';
  // Preserve partial support if the provider omitted the entire bracket.
  if (grid.nodes.length || result.infos.length !== 1) return 'unresolved';
  const [info] = result.infos;
  return info.type === 1 && info.seriesId === maps[0].series_id &&
    info.maps.length === ids.length && ids.every(id => info.maps.includes(id)) ? 'series_list_only' : 'unresolved';
}

export function reviewCalendar(input, {year, inputSha256, events, placementReview, disclosedFixtures}) {
  assert.equal(input.format, 'bo3-'+year+'-calendar-input-v1');
  const {inventory} = input.registry;
  const nativeMap = new Map(input.maps.rows.map(m => [m.match_id,m]));
  assert(input.maps.rows.length && input.maps.rows.every(m => m.total === nativeMap.size));
  assert.equal(nativeMap.size, input.maps.rows.length);
  assert.equal(input.editions.length, events.length);
  const editions = events.map(([leagueId,edition,name,stages]) => {
    const data = input.editions.find(e => e.leagueId === leagueId && e.edition === edition);
    assert.equal(String(data.cat.id), edition);
    const source = {name,leagueId,edition,meetings:data.meetings,stages:{rows:data.cat.stages,total:data.cat.stages.length}};
    assert.equal(source.meetings.sources.length, Math.ceil(source.meetings.total/100));
    source.meetings.sources.forEach((s,i) => {
      const url = new URL(s.url);
      assert.equal(url.origin + url.pathname, 'https://api.pandascore.co/dota2/matches');
      assert.equal(url.searchParams.get('filter[serie_id]'), edition);
      assert.equal(url.searchParams.get('page'), String(i+1));
    });
    assert.equal(new URL(data.native.source.url).searchParams.get('league_id'), leagueId);
    const rows = input.maps.rows.filter(m => String(m.leagueid) === leagueId);
    const groups = Object.groupBy(rows, m => m.series_id);
    const report = reviewEdition(source, {leagueId,edition,stages}, rows, {leagueId,candidateSeriesIds:Object.keys(groups)}, inventory);
    assert(report.stages.every(s => s.unfinishedOrLate === 0));
    const disclosed = new Set();
    for (const [league,day,opponent,expected] of disclosedFixtures) {
      if (league !== leagueId) continue;
      const matching = source.meetings.rows.filter(m => m.status === 'finished' && m.format === 3 &&
        m.beginAt?.startsWith(day) && m.opponents.some(o => o.name === 'T1') &&
        (!opponent || m.opponents.some(o => o.name === opponent)));
      assert.deepEqual(matching.map(m => String(m.id)), [expected], 'Ambiguous disclosed fixture');
      disclosed.add(expected);
    }
    const parallel = parallelBindings(report, data.meetings.rows, groups, nativeMap);
    const bound = new Set();
    const matches = report.meetings.map(m => {
      const direct = disclosed.has(m.meetingId);
      const schedule = parallel.get(m.meetingId)?.seriesId ??
        (m.candidates.length === 1 && report.meetings.filter(f => f.candidates.includes(m.candidates[0])).length === 1 ? m.candidates[0] : null);
      const maps = schedule ? groups[schedule] : [];
      const kind = schedule ? membership(maps,data.native.grid) : 'unresolved';
      const registered = inventory.pandaScoreMeetingIds.includes(m.meetingId) || (schedule !== null &&
        (inventory.openDotaSeriesIds.includes(schedule) || maps.some(map => inventory.mapIds.includes(map.match_id))));
      if (schedule) {
        assert(!bound.has(schedule));
        bound.add(schedule);
      }
      return {meetingId:m.meetingId,stage:m.stage,seriesId:schedule,mapIds:maps.map(map=>map.match_id),
        scheduleStatus:m.status,membership:kind,registered,direct,placementReview:placementReview.has(leagueId)};
    });
    return {name,edition,leagueId,listed:source.meetings.total,stages:report.stages,matches};
  });
  const matches = editions.flatMap(e=>e.matches);
  assert.equal(new Set(matches.map(m=>m.meetingId)).size,matches.length);
  assert.equal(matches.filter(m=>m.direct).length,disclosedFixtures.length);
  return {format:'bo3-'+year+'-calendar-review-v1',inputSha256,registryRevisions:input.registry.revisions,
    registryObservedAt:input.registry.observedAt,editions,independentSeriesAdmitted:0};
}

export function review(input) {
  return reviewCalendar(input, {year:2021,inputSha256,events,placementReview,disclosedFixtures});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input,output,...rest] = process.argv.slice(2);
  assert(input && output && !rest.length,'Supply the frozen input and a new output path');
  const bytes = await readFile(input);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),inputSha256,'Input digest mismatch');
  const report = review(JSON.parse(bytes));
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  for (const {name,matches,listed} of report.editions) {
    const clean = matches.filter(m=>!m.registered && !m.direct);
    console.log(name,{listed,bo3:matches.length,registry:matches.filter(m=>m.registered).length,
      direct:matches.filter(m=>m.direct).length,bound:matches.filter(m=>m.seriesId).length,
      nodes:clean.filter(m=>m.membership==='verified_node').length,lists:clean.filter(m=>m.membership==='series_list_only').length,
      open:clean.filter(m=>m.membership==='verified_node' && !m.placementReview).length});
  }
}
