import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {reviewCalendar} from './review-bo3-2021-calendar.mjs';
import {bracketDisclosure, finalistHoldIds} from './review-bo3-2022-schedule.mjs';

const inputSha256 = 'a8868fc105d27d6575e97b55c3f20ff19d609bd2171b033dac01795d2c6dde47';
const events = [
  ['11517','2383','DreamLeague Season 13',[3541,3542,3543,3544,3545]],
  ['12245','2865','OMEGA League: Europe Immortal Division',[4510,4511,4512,4513]],
  ['12436','3026','ESL One Germany 2020',[4888,4908]],
  ['12548','3107','EPIC League Season 2 Division 1',[5057,5188]]
];

// The league includes qualifiers. Locate the main final through its games before using any edges.
export function bindChampionshipFinal(maps, native, fixture) {
  const games = fixture.games.filter(g => g.status === 'finished').sort((a,b) => a.position-b.position);
  assert(games.length >= 3 && games.length <= 5 && games.every((g,i) => g.position === i+1 && g.forfeit === false));
  const groups = Object.groupBy(maps, m => m.series_id);
  const candidates = native.grid.nodes.filter(n => {
    if (n.type !== 3 || !n.started || !n.completed || new Set(n.maps).size !== games.length || n.maps.length !== games.length) return false;
    const ordered = (groups[n.seriesId] ?? []).toSorted((a,b) => Number(a.start_time)-Number(b.start_time));
    return ordered.length === games.length && ordered.every((m,i) => n.maps.includes(m.match_id) && m.series_type === 2 &&
      Number(m.start_time)*1000 < Date.parse(games[i].endAt) &&
      (Number(m.start_time)+m.duration)*1000 > Date.parse(games[i].beginAt));
  });
  assert.equal(candidates.length,1,'Missing unique native final');
  const finals = native.nodes.filter(n => String(n.node) === candidates[0].nodeId && n.win === 0 && n.loss === 0);
  assert.equal(finals.length,1);
  return finals[0];
}

export function applyPlacementEvidence(input, edition, playoffStage, names) {
  const source = input.editions.find(e => e.leagueId === edition.leagueId);
  const fixtures = source.meetings.rows;
  const finalists = finalistHoldIds(fixtures,names);
  const final = bindChampionshipFinal(input.maps.rows.filter(m => String(m.leagueid) === source.leagueId),
    source.native,fixtures.find(f => f.status === 'finished' && f.format === 5));
  for (const match of edition.matches) {
    if (match.stage !== playoffStage || match.membership !== 'verified_node') continue;
    const fixture = fixtures.find(f => String(f.id) === match.meetingId);
    const nodes = source.native.nodes.filter(n => String(n.series) === match.seriesId);
    assert.equal(nodes.length,1);
    const disclosure = bracketDisclosure(nodes[0],final,fixture.opponents.filter(o => finalists.has(o.id)).length);
    if (disclosure && disclosure !== 'SCOPE_REVIEW') match.disclosure = disclosure;
  }
}

export function review(input) {
  assert.deepEqual(input.calendar.filter(e => !e.cancelled).map(e => e.tournament).sort(),events.map(e=>e[2]).sort());
  const report = reviewCalendar(input, {year:2020,inputSha256,events,placementReview:new Set(['11517']),disclosedFixtures:[]});
  applyPlacementEvidence(input,report.editions[0],3545,['Team Secret','Evil Geniuses']);
  const [losAngeles,playIn] = input.boundary;
  assert.deepEqual(input.boundaryEditions.map(e=>e.id),[2424,3171]);
  assert(losAngeles.rows.every(f=>f.status==='canceled') && losAngeles.total===losAngeles.rows.length);
  const ids = new Set(report.editions.flatMap(e=>e.matches.map(m=>m.meetingId)));
  assert.equal(playIn.total,playIn.rows.length);
  assert(playIn.rows.every(f=>f.status==='finished' && f.format===3 && f.stage===5185 && !ids.has(String(f.id))));
  const matches = report.editions.flatMap(e => e.matches);
  const available = matches.filter(m => !m.registered && !m.disclosure && m.scheduleStatus !== 'technical');
  return {...report,calendar:input.calendar,canceledLosAngelesListings:losAngeles.total,
    // An initial search diagnostic also displayed placement columns from two adjacent years.
    otherPlacementHolds:[
      {tournament:'The Chongqing Major',year:2019,finalists:['Team Secret','Virtus.pro']},
      {tournament:'WePlay AniMajor',year:2021,finalists:['PSG.LGD','Evil Geniuses']}
    ],
    separateInterdivisionBo3:playIn.total,summary:{
      finishedBo3:matches.length,
      scheduleBound:matches.filter(m => m.seriesId).length,
      registeredOverlap:matches.filter(m => m.registered).length,
      knownFromBracket:matches.filter(m => m.disclosure).length,
      upperBeforeRosterChecks:available.length,
      verifiedOutsidePlacementHold:available.filter(m => m.membership === 'verified_node' && !m.placementReview).length
    }};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input,output,...rest] = process.argv.slice(2);
  assert(input && output && !rest.length,'Supply the frozen input and a new output path');
  const bytes = await readFile(input);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),inputSha256,'Input digest mismatch');
  const report = review(JSON.parse(bytes));
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  for (const e of report.editions) {
    const clean = e.matches.filter(m => !m.registered && !m.disclosure && m.scheduleStatus !== 'technical');
    console.log(e.name, {denominator:e.matches.length,bound:e.matches.filter(m=>m.seriesId).length,
      seen:e.matches.filter(m=>m.registered).length,forced:e.matches.filter(m=>m.disclosure).length,
      upper:clean.length,nodes:clean.filter(m=>m.membership==='verified_node').length,
      lists:clean.filter(m=>m.membership==='series_list_only').length});
  }
}
