import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {refinePairs} from './bind-2025-bo3-meetings.mjs';
import {pinned,sha} from './research-inputs.mjs';

const leagueId = '17588';
const edition = '8935';
const stages = [15797,15798];
const priorSha = '0d852c024553478680c3a72dd8ce50fc62d429907262d93fa63ceb969819d67d';
const pins = {
  calendar:'e3bb729eb94e6220bc28b419086c8de0a2a1ec6ab8c7f938ef7a8c8865b8d471',
  schedule:'5d63710e03669e7a06fb12601e51ed09f105272cca99f1cd48c331ffb295a084',
  opponents:'eac6500a47db2aa075dfdef82007420afd9bab4d55dbc237f56332d8873f7de2',
  mapTeams:'6779187f2a12e51a85628a20c4f34ddc61d2afa3441b4e82207680bef47485a9'
};

export function bindCompleteSchedule(review, opponents, mapTeams, maps, inventory) {
  const ambiguous = review.meetings.filter(m => m.candidates.length > 1);
  const claimsNeedingPairs = opponents.filter(row => ambiguous.some(m => m.meetingId === String(row.id)));
  assert.equal(claimsNeedingPairs.length, ambiguous.length, 'Missing opponents for ambiguous meeting');
  // Resolve competing claims first. Require one distinct native series for every played meeting below.
  const resolved = refinePairs(review.meetings,claimsNeedingPairs,mapTeams,maps);
  const used = new Set();
  return resolved.map(m => {
    assert.equal(m.candidates.length,1,'Missing or ambiguous native series');
    const [seriesId] = m.candidates;
    assert(!used.has(seriesId),'Native series claimed twice');
    used.add(seriesId);
    const group = maps.filter(map => map.series_id === seriesId);
    const observed = opponents.find(o => String(o.id) === m.meetingId);
    // For a unique interval, a second source can corroborate an opponent even when the other label varies.
    if (observed) {
      assert.equal(observed.stage,m.stage);
      const names = observed.teams.map(n => n.trim().toLowerCase());
      assert(group.length && names.some(name => group.every(map => {
        const teams = mapTeams.find(row => row.match_id === map.match_id && row.series_id === seriesId);
        return teams && [teams.radiant_name,teams.dire_name].some(n => n.trim().toLowerCase() === name);
      })), 'No corroborating opponent across the native maps');
    }
    const mapIds = group.map(row => row.match_id).sort();
    const hits = {meeting:inventory.pandaScoreMeetingIds.includes(m.meetingId),
      series:inventory.openDotaSeriesIds.includes(seriesId),maps:mapIds.filter(id => inventory.mapIds.includes(id))};
    return {meetingId:m.meetingId,stage:m.stage,seriesId,mapIds,hits,
      binding:ambiguous.some(a => a.meetingId === m.meetingId) ? 'intervals_and_both_opponents' : 'unique_intervals',
      directHit:hits.meeting || hits.series || hits.maps.length > 0};
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, archivedReport, ...extra] = process.argv.slice(2);
  assert(output && !extra.length,'Expected a new report path and optional archived report');
  const local = name => '.tools/'+name;
  const prior = await pinned(local('s3-09-pc2-tier-calendar-20261207-r2.json'),priorSha);
  const registryPath = local('tier-calendar-registry-current.json');
  const registry = await pinned(registryPath,prior.inputs[registryPath]);
  const archivePins = Object.entries(prior.inputs).filter(([path]) => path.startsWith(local('bo3-historical-map-metadata-')));
  assert.equal(archivePins.length,3);
  const maps = (await Promise.all(archivePins.map(([p,h]) => pinned(p,h)))).flatMap(a => a.rows)
    .filter(r => String(r.leagueid) === leagueId);
  const catalog = await pinned(local('bo3-2025-panda-catalogue.json'),pins.calendar);
  const evidence = archivedReport ? JSON.parse(await readFile(archivedReport)).evidence : {
    meetings:await pinned(local('bo3-2025-panda-8935.json'),pins.schedule),
    opponents:await pinned(local('fissure-parallel-meeting.json'),pins.opponents),
    mapTeams:await pinned(local('fissure-parallel-native.json'),pins.mapTeams)
  };
  const {meetings,opponents,mapTeams} = evidence;
  for (const [page,expected] of [[meetings,pins.schedule],[opponents,pins.opponents],[mapTeams,pins.mapTeams]]) {
    assert.equal(sha(JSON.stringify(page)+'\n'),expected,'Source projection differs from pinned receipt');
  }
  const entry = catalog.rows.find(e => String(e.id) === edition);
  const source = {leagueId,edition,name:entry.league,meetings,stages:{total:stages.length,rows:entry.stages}};
  const review = reviewEdition(source,{leagueId,edition,stages},maps,{leagueId,candidateSeriesIds:[]},registry.inventory);
  assert(review.stages.every(s => s.technicalBo3 === 0 && s.unfinishedOrLate === 0));
  const rows = bindCompleteSchedule(review,opponents.rows,mapTeams.rows,maps,registry.inventory);
  const report = {format:'bo3-fissure-playground-schedule-review-v1',leagueId,edition,priorSha,pins,
    archivePins:Object.fromEntries(archivePins),registrySha:prior.inputs[registryPath],registryObservedAt:registry.observedAt,
    cutoff:prior.cutoff,stages:review.stages,listed:meetings.total,playedBo3:rows.length,
    directlyExposed:rows.filter(r => r.directHit).length,nativeMaps:rows.reduce((n,r) => n+r.mapIds.length,0),
    rows,evidence:{meetings,opponents,mapTeams},independentlyAdmitted:0,registrationPerformed:false};
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes),report.listed,report.playedBo3,report.directlyExposed,report.nativeMaps);
}
