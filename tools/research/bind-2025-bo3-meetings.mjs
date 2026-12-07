import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {capacitySources} from './historical-bo3-exposure-capacity.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {pinned, sha} from './research-inputs.mjs';

const editions = [
  ['18046',9234,[16443,16444]],
  ['18633',9766,[17743,17744,17745]],
  ['18863',9785,[17790,17791]],
  ['17420',9889,[18070,18098,18127]]
];

function pair(names) {
  assert(names.length === 2 && names.every(n => typeof n === 'string' && n.trim()));
  const keys = names.map(n => n.trim().toLowerCase()).sort();
  assert.notEqual(keys[0],keys[1]);
  return JSON.stringify(keys);
}

// Keep every time-compatible alternative unless both sources identify the teams on every map.
export function refinePairs(meetings, opponents, mapTeams, maps) {
  const byMeeting = new Map(opponents.map(row => [String(row.id), row]));
  assert.equal(byMeeting.size, opponents.length);
  const byMap = new Map(mapTeams.map(row => [row.match_id, row]));
  assert.equal(byMap.size, mapTeams.length);
  return meetings.map(m => {
    const observed = byMeeting.get(m.meetingId);
    if (!observed) return m;
    assert.equal(observed.stage,m.stage);
    const expected = pair(observed.teams);
    const candidates = m.candidates.filter(id => {
      const group = maps.filter(row => row.series_id === id);
      assert(group.length >= 2 && group.length <= 3);
      const names = group.map(row => {
        const teams = byMap.get(row.match_id);
        assert.equal(teams?.series_id,id,'missing team evidence on a time-compatible map');
        return pair([teams.radiant_name,teams.dire_name]);
      });
      assert.equal(new Set(names).size,1,'inconsistent opponents within series');
      return names[0] === expected;
    });
    return {...m,candidates};
  });
}

async function audit(archive, receipts) {
  const inputs = {};
  async function load(dir,name) {
    const bytes = await readFile(join(dir,name));
    inputs[name] = sha(bytes);
    return JSON.parse(bytes);
  }
  const prior = await pinned('docs/evidence/s3-09-bo3-remaining-membership.json','62c75abb7d69daadda0ae31f149ed5c3d2ea89a83dab30ca0fe68cb0f9bfc8f7');
  const older = await pinned('docs/evidence/s3-09-pc1-seven-archives-20261207.json','58fe04e8d32ee1e014e34cf39abf2334bb5dbf39232051483f9f76a5b7a32609');
  const panel = await pinned('.tools/pc1-bo3-exposure-capacity-r1.json',older.panel);
  const maps = (await Promise.all(prior.metadataInputs.map(p => pinned(join(archive,p.path.slice(7)),p.sha256)))).flatMap(p => p.rows);
  const catalog = await load(archive,'bo3-2025-panda-catalogue.json');
  const opponents = await load(archive,'bo3-2025-panda-parallel.json');
  const teams = await load(receipts,'pc1-bo3-2025-parallel.json');
  assert.equal(sha(teams.body),teams.sha256);
  const registry = await load(receipts,'pc1-bo3-2025-registry-r1.json');
  assert([...prior.registry.revisions,...panel.registryRevisions].every(r => registry.revisions.includes(r)));
  const projections = await pinned('.tools/pc1-bo3-archive-exposures-r1.json','ac811d9a67f7fe0896e097c1b219fe81a6f74f0700b847036f2ab3e9c5484efe');
  const {sources} = await capacitySources(projections);
  const ids = {};
  for (const key of Object.keys(registry.inventory)) {
    ids[key] = new Set(registry.inventory[key]);
    for (const source of Object.values(sources)) for (const id of source[key]) ids[key].add(id);
  }
  const inventory = Object.fromEntries(Object.entries(ids).map(([k,v]) => [k,[...v]]));
  const results = [];
  const seen = new Set(panel.rows.map(r => r.meetingId));
  const seenSeries = new Set(panel.rows.map(r => r.seriesId));
  const seenMaps = new Set(panel.rows.flatMap(r => r.mapIds));
  for (const [leagueId,id,stages] of editions) {
    assert(!panel.editions.some(e => e.editionId === leagueId));
    const entry = prior.editions.find(e => e.leagueId === leagueId);
    const cat = catalog.rows.find(e => e.id === id);
    assert(Date.parse(cat.begin) >= Date.parse(entry.window.from) && Date.parse(cat.end) < Date.parse(entry.window.until));
    const page = await load(archive,'bo3-2025-panda-'+id+'.json');
    assert(page.sources.every(s => new URL(s.url).searchParams.get('filter[serie_id]') === String(id)));
    for (const row of page.rows) {
      assert(!seen.has(String(row.id)));
      seen.add(String(row.id));
    }
    const source = {leagueId,edition:String(id),name:entry.name,meetings:page,stages:{total:stages.length,rows:cat.stages}};
    const frozen = {leagueId,candidateSeriesIds:entry.rows.map(r => r.seriesId)};
    const review = reviewEdition(source,{leagueId,edition:String(id),stages},maps,frozen,inventory);
    const pairRows = opponents.rows.filter(r => stages.includes(r.stage));
    assert(pairRows.every(r => review.meetings.some(m => m.meetingId === String(r.id))));
    const leagueMaps = maps.filter(m => String(m.leagueid) === leagueId);
    const resolved = refinePairs(review.meetings,pairRows,JSON.parse(teams.body).rows,leagueMaps);
    const candidates = entry.rows.map(row => {
      assert.equal(row.issues.length,0);
      assert(!seenSeries.has(row.seriesId),'series already counted in another candidate');
      seenSeries.add(row.seriesId);
      for (const mapId of row.nativeMaps) {
        assert(!seenMaps.has(mapId),'map already counted in another candidate');
        seenMaps.add(mapId);
      }
      assert.deepEqual(leagueMaps.filter(m => m.series_id === row.seriesId).map(m => m.match_id).sort(),[...row.nativeMaps].sort());
      const claims = resolved.filter(m => m.candidates.includes(row.seriesId));
      const meeting = claims.length === 1 && claims[0].candidates.length === 1 ? claims[0] : null;
      const hits = {mapIds:row.nativeMaps.filter(m => ids.mapIds.has(m)),seriesId:ids.openDotaSeriesIds.has(row.seriesId),
        meetingId:meeting ? ids.pandaScoreMeetingIds.has(meeting.meetingId) : null};
      const exposed = hits.mapIds.length > 0 || hits.seriesId || hits.meetingId === true || row.exposureHits.length > 0;
      return {seriesId:row.seriesId,mapIds:row.nativeMaps,meetingId:meeting?.meetingId ?? null,
        binding:!meeting ? 'unresolved' : pairRows.some(r => String(r.id) === meeting.meetingId) ? 'intervals_and_team_pair' : 'unique_intervals',
        hits,sourcesWithHits:Object.entries(sources).filter(([,s]) => row.nativeMaps.some(m => s.mapIds.has(m)) ||
          s.openDotaSeriesIds.has(row.seriesId) || s.pandaScoreMeetingIds.has(meeting?.meetingId)).map(([name]) => name),
        status:exposed ? 'exposed' : meeting ? 'no_recorded_overlap' : 'membership_pending'};
    });
    results.push({name:entry.name,leagueId,edition:id,scheduleSources:page.sources,
      listed:page.total,stages:review.stages,finishedBo3:review.finishedBo3,previousObservedBo3:entry.previousObservedBo3,
      possible:candidates.filter(r => r.status === 'no_recorded_overlap').length,candidates});
  }
  const possible = results.reduce((n,e) => n+e.possible,0);
  const finished = results.reduce((n,e) => n+e.finishedBo3,0);
  return {format:'bo3-2025-meeting-exposure-v1',inputs,registry:{observedAt:registry.observedAt,revisions:registry.revisions},
    editions:results,addedMaximum:possible,finishedBo3:finished,priorMaximum:older.capacity.maximum,
    combinedMaximum:older.capacity.maximum+possible,combinedPlayed:older.capacity.played+finished,minimumSeries:older.capacity.minimumSeries,
    tierOneScopeVerified:false,independentlyAdmitted:0,registrationPerformed:false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [archive,receipts,output] = process.argv.slice(2);
  assert(archive && receipts && output,'expected archive directory, receipt directory and new report path');
  await writeFile(output,JSON.stringify(await audit(archive,receipts),null,2)+'\n',{flag:'wx'});
}
