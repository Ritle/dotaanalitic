import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './research-inputs.mjs';

const priorPath = '.tools/s3-09-pc2-tier-calendar-20261207-r2.json';
const priorSha = '0d852c024553478680c3a72dd8ce50fc62d429907262d93fa63ceb969819d67d';
const schedulePath = 'docs/evidence/s3-09-pc2-blast-ii-iii-schedules.json';

export function reconcileSchedule(edition, maps, inventory, cutoff) {
  const planned = new Map([['Grand Final', 5]]);
  for (const number of [1, 2]) {
    for (const label of ['Semi Final', 'Quarter Final', 'Round 2 Match', 'Round 1 Match']) {
      planned.set(label + ' ' + number, 3);
    }
  }
  for (const group of ['A', 'B']) {
    for (let i = 1; i <= 10; i++) planned.set('Group ' + group + ' · Match: #' + i, 1);
  }
  const native = maps.filter(map => String(map.leagueid) === edition.openDotaLeagueId);
  const usedSeries = new Set();
  const usedOrganizerIds = new Set();
  const meetings = [];
  for (const row of edition.rows) {
    assert.equal(planned.get(row.stage), row.format, 'Unknown, duplicate or wrong-format slot');
    planned.delete(row.stage);
    if (row.format !== 3) continue;
    assert(/^[a-f0-9]{8}$/.test(row.blastSeriesKey) && !usedOrganizerIds.has(row.blastSeriesKey));
    usedOrganizerIds.add(row.blastSeriesKey);
    const anchor = native.filter(map => map.match_id === row.mapId);
    assert.equal(anchor.length, 1, 'Expected one native map for the organizer ID');
    const seriesId = anchor[0].series_id;
    assert(/^[1-9]\d*$/.test(seriesId) && !usedSeries.has(seriesId), 'Native series reused or missing');
    usedSeries.add(seriesId);
    const group = native.filter(map => map.series_id === seriesId).sort((a,b) => a.start_time - b.start_time);
    assert([2,3].includes(group.length) && new Set(group.map(m => m.match_id)).size === group.length);
    let previousEnd = 0;
    for (const map of group) {
      const start = Number(map.start_time) * 1000;
      assert(Number.isSafeInteger(start) && start >= previousEnd && map.series_type === 1);
      assert.equal(new Date(start).toISOString().slice(0,10), row.date, 'Unexpected game date');
      assert(Number.isSafeInteger(map.duration) && map.duration > 0);
      previousEnd = start + map.duration * 1000;
      assert(previousEnd < Date.parse(cutoff), 'Map not finished before cutoff');
    }
    const mapIds = group.map(map => map.match_id);
    const exposedMaps = mapIds.filter(id => inventory.mapIds.includes(id));
    const seriesHit = inventory.openDotaSeriesIds.includes(seriesId);
    meetings.push({...row, seriesId, mapIds, exposedMaps, seriesHit, directHit: seriesHit || exposedMaps.length > 0});
  }
  assert.equal(planned.size, 0, 'Incomplete organizer schedule');
  return {name:edition.name, leagueId:edition.openDotaLeagueId, schedule:edition.schedule,
    listed:edition.rows.length, playedBo3:meetings.length, directlyExposed:meetings.filter(m => m.directHit).length, meetings};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output,...rest] = process.argv.slice(2);
  assert(output && !rest.length, 'Expected a new report path');
  const prior = await pinned(priorPath, priorSha);
  const registryPath = '.tools/tier-calendar-registry-current.json';
  const registry = await pinned(registryPath, prior.inputs[registryPath]);
  const archives = Object.entries(prior.inputs).filter(([name]) => name.startsWith('.tools/bo3-historical-map-metadata-'));
  assert.equal(archives.length, 3);
  const maps = (await Promise.all(archives.map(([name, hash]) => pinned(name,hash)))).flatMap(archive => archive.rows);
  const schedules = await pinned(schedulePath, '5957bef90753f43b068f12046a7830f10bbb68a33dcc316d35d2faa3cb6d1110');
  const editions = schedules.editions.map(e => reconcileSchedule(e, maps, registry.inventory, prior.cutoff));
  const report = {format:'bo3-blast-2025-schedule-reconciliation-v1', priorSha, scheduleSha:'5957bef90753f43b068f12046a7830f10bbb68a33dcc316d35d2faa3cb6d1110',
    registrySha:prior.inputs[registryPath], registryObservedAt:registry.observedAt, cutoff:prior.cutoff,
    sources:schedules.editions.map(e => e.formatSource), protectionNote:schedules.protectionNote, editions,
    independentlyAdmitted:0, registrationPerformed:false};
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes), editions.map(e => [e.name,e.listed,e.playedBo3,e.directlyExposed]));
}
