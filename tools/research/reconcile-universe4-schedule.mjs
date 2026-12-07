import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {pinned, sha} from './research-inputs.mjs';

const leagueId = '17907', edition = '9150', stages = [16282,16297];
const priorSha = '0d852c024553478680c3a72dd8ce50fc62d429907262d93fa63ceb969819d67d';
const catalogSha = 'e3bb729eb94e6220bc28b419086c8de0a2a1ec6ab8c7f938ef7a8c8865b8d471';
const inputs = {
  schedule:['bo3-2025-panda-9150.json','9f883d0a4a98c69a73de4c64c0ca1bc5fca90748ed1b87f4155acaf6b62cdbea'],
  teams:['universe4-native-teams.json','ed5ee8394daaa80575bfa91eb37e55e89948576f61c8d2ba9cdb024991c0c328'],
  organizer:['universe4-organizer.json','058efd50b28540ab4a9308f715596d00c9244dbc7561ebe4f67e8da19edb0327']
};
const norm = value => value.trim().toLowerCase();
const day = ms => new Date(ms).toISOString().slice(0,10);

function nativeGroups(maps, teams, cutoff) {
  const groups = new Map(), byMap = new Map(teams.map(t => [t.match_id,t]));
  assert.equal(byMap.size,teams.length);
  assert.deepEqual([...byMap.keys()].sort(), maps.map(m => m.match_id).sort());
  for (const map of maps) {
    const t = byMap.get(map.match_id);
    assert.equal(t.series_id,map.series_id);
    const sides = [[t.radiant_team_id,norm(t.radiant_name)],[t.dire_team_id,norm(t.dire_name)]].sort();
    assert(sides.every(([id,name]) => /^[1-9]\d*$/.test(id) && name));
    assert(sides[0][0] !== sides[1][0] && sides[0][1] !== sides[1][1]);
    const group = groups.get(map.series_id) ?? {sides,maps:[]};
    assert.deepEqual(sides,group.sides,'Native teams changed within a series');
    const start = Number(map.start_time)*1000, end = start+map.duration*1000;
    assert(Number.isSafeInteger(start) && start>0 && Number.isSafeInteger(map.duration) && start<end && end<Date.parse(cutoff));
    group.maps.push({id:map.match_id,start,end});
    groups.set(map.series_id,group);
  }
  for(const g of groups.values()) {
    g.maps.sort((a,b) => a.start-b.start);
    assert([2,3].includes(g.maps.length) && g.maps.every((m,i) => !i || g.maps[i-1].end<=m.start));
  }
  return groups;
}

// Bind a label to a native team only inside this edition. Two different literal opponents
// must independently identify the same remaining side using all the game's time intervals.
export function editionTeamBindings(meetings, groups) {
  const names = new Map();
  for (const {sides} of groups.values()) for (const [id,label] of sides) {
    if (names.has(label)) assert.equal(names.get(label),id,'Ambiguous native label');
    names.set(label,id);
  }
  const witnesses = new Map();
  for (const m of meetings) for (const label of m.labels) {
    if (names.has(label)) continue;
    const opponent = m.labels.find(n => n !== label);
    const choices = m.candidates.map(id => groups.get(id).sides)
      .filter(sides => sides.some(side => side[1] === opponent));
    if (choices.length !== 1) continue;
    const [id] = choices[0].find(side => side[1] !== opponent);
    const entry = witnesses.get(label) ?? {id,anchors:[]};
    assert.equal(entry.id,id,'Conflicting tournament team evidence');
    entry.anchors.push({meetingId:m.meetingId,opponent});
    witnesses.set(label,entry);
  }
  for (const [label,entry] of witnesses) {
    assert(new Set(entry.anchors.map(a => a.opponent)).size >= 2,'Insufficient distinct opponent evidence');
    names.set(label,entry.id);
  }
  const labels = new Set(meetings.flatMap(m => m.labels));
  assert([...labels].every(label => names.has(label)),'Unresolved tournament label');
  assert.equal(new Set([...labels].map(label => names.get(label))).size,labels.size,'Conflicting tournament labels');
  return {names,witnesses:Object.fromEntries(witnesses)};
}

export function assignSeries(m,groups,names) {
  const rawIds = m.labels.map(label => names.get(label)).sort();
  const fallback = m.candidates.length === 0;
  let candidates = fallback ? [...groups.keys()] : m.candidates;
  candidates = candidates.filter(id => {
    const group = groups.get(id);
    if (!group.sides.every(([teamId],i) => teamId===rawIds[i])) return false;
    if (!fallback) return true;
    // A series-level link does not certify conflicting individual provider clocks.
    return m.status==='time_unresolved' && group.sides.every(([,label]) => m.labels.includes(label)) &&
      group.maps.length===m.gameCount && group.maps.every(map => day(map.start)===m.date && day(map.end)===m.date) &&
      group.maps.some(map => map.start<m.end && map.end>m.begin);
  });
  assert.equal(candidates.length,1,'Missing or ambiguous meeting membership');
  return {seriesId:candidates[0],binding:fallback?'date_literal_pair_map_count_and_series_interval':'game_intervals_and_tournament_teams'};
}

async function main() {
  const [output,archive,...rest] = process.argv.slice(2);
  assert(output && !rest.length,'Expected new output path and optional archived report');
  const prior = await pinned('.tools/s3-09-pc2-tier-calendar-20261207-r2.json',priorSha);
  const registryPath = '.tools/tier-calendar-registry-current.json';
  const registry = await pinned(registryPath,prior.inputs[registryPath]);
  const catalog = await pinned('.tools/bo3-2025-panda-catalogue.json',catalogSha);
  const archivePins = Object.entries(prior.inputs).filter(([p]) => p.startsWith('.tools/bo3-historical-map-metadata-'));
  assert.equal(archivePins.length,3);
  const maps = (await Promise.all(archivePins.map(([p,h]) => pinned(p,h)))).flatMap(a => a.rows)
    .filter(m => String(m.leagueid)===leagueId && m.series_type===1);
  const evidence = archive ? JSON.parse(await readFile(archive)).evidence : {};
  for (const [key,[file,digest]] of Object.entries(inputs)) {
    if (!archive) evidence[key] = await pinned('.tools/'+file,digest);
    assert.equal(sha(JSON.stringify(evidence[key])+'\n'),digest);
  }
  const {schedule,teams,organizer} = evidence;
  const entry = catalog.rows.find(e => String(e.id)===edition);
  assert.equal(organizer.teams,16);
  assert.deepEqual(organizer.stages.map(s => norm(s.title)),['group stage','playoff']);
  assert.deepEqual(stages.map(id => norm(entry.stages.find(s => s.id===id).name)),['group stage','playoffs']);
  for (const row of schedule.rows) {
    const stage = organizer.stages[stages.indexOf(row.stage)];
    assert(stage && row.beginAt.slice(0,10)>=stage.start.slice(0,10) && row.endAt.slice(0,10)<=stage.end.slice(0,10));
  }
  const source = {leagueId,edition,name:organizer.title,meetings:schedule,stages:{total:stages.length,rows:entry.stages}};
  const review = reviewEdition(source,{leagueId,edition,stages},maps,{leagueId,candidateSeriesIds:[]},registry.inventory);
  assert(review.stages.every(s => !s.technicalBo3 && !s.unfinishedOrLate));
  const groups = nativeGroups(maps,teams.rows,prior.cutoff);
  const meetings = review.meetings.map(m => {
    const row = schedule.rows.find(r => String(r.id)===m.meetingId);
    const labels = row.teams.map(norm);
    assert.equal(new Set(labels).size,2);
    return {...m,labels,gameCount:row.games.filter(g => g.status==='finished').length,
      date:row.beginAt.slice(0,10),begin:Date.parse(row.beginAt),end:Date.parse(row.endAt)};
  });
  const {names,witnesses} = editionTeamBindings(meetings,groups);
  const rows = meetings.map(m => {
    const binding = assignSeries(m,groups,names);
    const mapIds = groups.get(binding.seriesId).maps.map(map => map.id);
    const hits = {meeting:registry.inventory.pandaScoreMeetingIds.includes(m.meetingId),
      series:registry.inventory.openDotaSeriesIds.includes(binding.seriesId),maps:mapIds.filter(id => registry.inventory.mapIds.includes(id))};
    return {meetingId:m.meetingId,stage:m.stage,...binding,mapIds,hits,directHit:hits.meeting||hits.series||hits.maps.length>0};
  });
  assert.equal(new Set(rows.map(r => r.seriesId)).size,rows.length,'Native series reused');
  assert.equal(rows.length,groups.size,'Native catalogue and played schedule differ');
  const report = {format:'bo3-fissure-universe4-schedule-review-v1',edition,leagueId,priorSha,catalogSha,inputs,archivePins,
    cutoff:prior.cutoff,registrySha:prior.inputs[registryPath],registryObservedAt:registry.observedAt,stages:review.stages,
    listed:schedule.total,playedBo3:rows.length,nativeMaps:maps.length,directlyExposed:rows.filter(r => r.directHit).length,
    rows,tournamentTeamWitnesses:witnesses,evidence,independentlyAdmitted:0,registrationPerformed:false};
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes),report.listed,report.playedBo3,report.nativeMaps,report.directlyExposed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
