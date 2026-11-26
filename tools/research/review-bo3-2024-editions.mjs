import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {reviewHistoricalBo3} from './review-historical-bo3-exposure.mjs';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {bindSeries} from './review-bo3-remaining-metadata.mjs';

const inputSha256 = '9cd4104d7ba2bf8e237484e4d946619fbaf8ac5d9323c790974ea11137a153ad';

export function screenEditions(input) {
  const {editions, openDota, exposure} = input;
  const inventory = exposure.inventory;
  const leagues = editions.map(e => e.leagueId);
  const metadata = {format:'bo3-historical-map-metadata-v1', leagues, ...openDota};
  const seen = Object.fromEntries(Object.entries(inventory).map(([field, ids]) => [field, new Set(ids)]));
  const screened = reviewHistoricalBo3([metadata], seen, {});
  const results = editions.map(source => {
    const {leagueId, edition, name, catalogue, meetings, valve} = source;
    const stages = catalogue.stages;
    assert.equal(String(catalogue.id), edition);
    assert.equal(valve.leagueId, leagueId);
    const provider = {leagueId, edition, name, meetings, stages:{total:stages.length, rows:stages}};
    const candidates = screened.editions.find(e => e.leagueId === leagueId);
    const schedule = reviewEdition(provider, {leagueId, edition, stages:stages.map(s => s.id)},
      openDota.rows, candidates, inventory);
    const rows = schedule.meetings.map(meeting => {
      if (meeting.status !== 'requires_identity_evidence') return meeting;
      const [seriesId] = meeting.candidates;
      const mapIds = openDota.rows.filter(m => String(m.leagueid) === leagueId && m.series_id === seriesId)
        .map(m => m.match_id);
      const binding = bindSeries(mapIds, valve.grid);
      if (binding.nativeMaps.some(id => seen.mapIds.has(id))) {
        return {...meeting, status:'previously_seen', seriesId, mapIds, issues:binding.issues};
      }
      return {...meeting, status:binding.issues.length ? 'valve_unresolved' : 'metadata_candidate',
        seriesId, mapIds, valveSeriesIds:binding.infos.map(s => s.seriesId), issues:binding.issues};
    });
    const statuses = {};
    for (const row of rows) statuses[row.status] = (statuses[row.status] ?? 0) + 1;
    const eligible = statuses.metadata_candidate ?? 0;
    // Native map IDs also detect exposure when the schedule lacks a unique time match.
    const valveBo3 = valve.grid.nodes.filter(n => n.type === 2).map(node => ({
      nodeId:node.nodeId, valveSeriesId:node.seriesId, maps:node.maps,
      previouslySeenMaps:node.maps.filter(id => seen.mapIds.has(id))
    }));
    return {name, leagueId, pandaEditionId:edition, stages:schedule.stages, providerTiers:[...new Set(stages.map(s => s.tier))],
      listedMeetings:meetings.total, finishedBo3:schedule.finishedBo3, observedOpenDotaBo3:candidates.observedBo3,
      previouslySeenOpenDotaBo3:candidates.excludedByExposure, valveBo3NodesWithMaps:valveBo3.length,
      valveBo3NodesWithSeenMap:valveBo3.filter(n => n.previouslySeenMaps.length > 0).length,
      valveBo3, emptyValveBo3Nodes:valve.emptyBo3,
      statuses, metadataCandidates:eligible, candidateFraction:rows.length ? eligible / rows.length : null, rows};
  });
  const finishedBo3 = results.reduce((sum, e) => sum + e.finishedBo3, 0);
  const metadataCandidates = results.reduce((sum, e) => sum + e.metadataCandidates, 0);
  return {format:'historical-bo3-2024-screen-v1', inputSha256, releaseScope:screened.releaseScope,
    registryObservedAt:exposure.observedAt, registryRevisions:exposure.revisions,
    editions:results, maps:screened.maps, finishedBo3, metadataCandidates,
    independentSeriesAdmitted:0, registrationAllowed:false};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputPath, outputPath, ...extra] = process.argv.slice(2);
  assert(inputPath && outputPath && !extra.length, 'Expected evidence package and new report file');
  const bytes = await readFile(inputPath);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), inputSha256, 'Different evidence package');
  const report = screenEditions(JSON.parse(bytes));
  await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n', {flag:'wx'});
  console.table(report.editions.map(({name, finishedBo3, metadataCandidates, statuses}) =>
    ({name, finishedBo3, metadataCandidates, ...statuses})));
}
