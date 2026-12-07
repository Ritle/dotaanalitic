import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {bindCompleteSchedule} from './reconcile-fissure-playground-schedule.mjs';
import {pinned, sha} from './research-inputs.mjs';

const leagueId = '17795', edition = '9222';
const stages = [16408,16409,16410];
const priorSha = '0d852c024553478680c3a72dd8ce50fc62d429907262d93fa63ceb969819d67d';
const catalogSha = 'e3bb729eb94e6220bc28b419086c8de0a2a1ec6ab8c7f938ef7a8c8865b8d471';
const scheduleSha = '718f15ca98a3c0ac0e56da1fbfbd7649f8a3a0238f3317c7ad9017fbb743326c';
const localDay = new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'});

export function stageFormats(schedule, event) {
  // The host's last calendar day extends past midnight UTC.
  const formats = stages.map(stageId => ({stageId,bo2:0,bo3:0,bo5:0}));
  for (const m of schedule.rows) {
    const stage = formats.find(f => f.stageId === m.stage);
    assert(stage && [2,3,5].includes(m.format) && m.status==='finished' && m.forfeit===false);
    assert(Date.parse(m.beginAt)<Date.parse(m.endAt) && localDay.format(new Date(m.beginAt))>=event.start &&
      localDay.format(new Date(m.endAt))<=event.end,'Meeting outside edition dates');
    stage['bo'+m.format]++;
  }
  return formats;
}

async function main() {
  const [output, archivedReport, ...extra] = process.argv.slice(2);
  assert(output && !extra.length,'Expected new output path and optional archived report');
  const prior = await pinned('.tools/s3-09-pc2-tier-calendar-20261207-r2.json',priorSha);
  const event = prior.editions.find(e => e.openDotaLeagueId===leagueId);
  assert.equal(event.name,'ESL One Raleigh 2025');
  const registryPath = '.tools/tier-calendar-registry-current.json';
  const registry = await pinned(registryPath,prior.inputs[registryPath]);
  const catalog = await pinned('.tools/bo3-2025-panda-catalogue.json',catalogSha);
  const entry = catalog.rows.find(e => String(e.id)===edition);
  assert.deepEqual([entry.league,entry.name],['ESL One','Raleigh 2025']);
  const archivePins = Object.entries(prior.inputs).filter(([name]) => name.startsWith('.tools/bo3-historical-map-metadata-'));
  assert.equal(archivePins.length,3);
  const maps = (await Promise.all(archivePins.map(([p,h]) => pinned(p,h)))).flatMap(a => a.rows)
    .filter(m => String(m.leagueid)===leagueId);
  const meetings = archivedReport ? JSON.parse(await readFile(archivedReport)).schedule :
    await pinned('.tools/bo3-2025-panda-9222.json',scheduleSha);
  assert.equal(sha(JSON.stringify(meetings)+'\n'),scheduleSha);
  const formats = stageFormats(meetings,event);
  const source = {leagueId,edition,name:event.name,stages:{total:stages.length,rows:entry.stages},meetings};
  const review = reviewEdition(source,{leagueId,edition,stages},maps,{leagueId,candidateSeriesIds:[]},registry.inventory);
  assert(review.stages.every(s => !s.technicalBo3 && !s.unfinishedOrLate));
  const rows = bindCompleteSchedule(review,[],[],maps,registry.inventory);
  for (const f of formats) assert.equal(rows.filter(r => r.stage===f.stageId).length,f.bo3);
  const mapIds = rows.flatMap(r => r.mapIds);
  assert.deepEqual([...mapIds].sort(),maps.filter(m => m.series_type===1).map(m => m.match_id).sort(),
    'Schedule and native BO3 map catalogue differ');
  const report = {format:'bo3-raleigh-2025-schedule-review-v1',name:event.name,leagueId,edition,
    priorSha,catalogSha,scheduleSha,archivePins,cutoff:prior.cutoff,
    registrySha:prior.inputs[registryPath],registryObservedAt:registry.observedAt,stages:review.stages,formats,
    listed:meetings.total,playedBo3:rows.length,nativeMaps:mapIds.length,directlyExposed:rows.filter(r => r.directHit).length,
    rows,schedule:meetings,independentlyAdmitted:0,registrationPerformed:false};
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes),report.listed,report.playedBo3,report.nativeMaps,report.directlyExposed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
