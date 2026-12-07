import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {reviewEdition} from './review-bo3-additional-brackets.mjs';
import {bindCompleteSchedule} from './reconcile-fissure-playground-schedule.mjs';
import {pinned, sha} from './research-inputs.mjs';

const priorSha = '0d852c024553478680c3a72dd8ce50fc62d429907262d93fa63ceb969819d67d';
const catalogSha = 'e3bb729eb94e6220bc28b419086c8de0a2a1ec6ab8c7f938ef7a8c8865b8d471';
export function countStageFormats(schedule, event, stages, timeZone, includeBo1=false) {
  const localDay = new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
  // The host's last calendar day extends past midnight UTC.
  const formats = stages.map(stageId => ({stageId,...(includeBo1 ? {bo1:0} : {}),bo2:0,bo3:0,bo5:0}));
  for (const m of schedule.rows) {
    const stage = formats.find(f => f.stageId === m.stage);
    assert(stage && Number.isInteger(m.format) && Object.hasOwn(stage,'bo'+m.format) && m.status==='finished' && m.forfeit===false);
    assert(Date.parse(m.beginAt)<Date.parse(m.endAt) && localDay.format(new Date(m.beginAt))>=event.start &&
      localDay.format(new Date(m.endAt))<=event.end,'Meeting outside edition dates');
    stage['bo'+m.format]++;
  }
  return formats;
}

export async function reconcileCompleteSchedule(policy, argv) {
  const {leagueId,edition,stages,scheduleSha} = policy;
  const [output, archivedReport, ...extra] = argv;
  assert(output && !extra.length,'Expected new output path and optional archived report');
  const prior = await pinned('.tools/s3-09-pc2-tier-calendar-20261207-r2.json',priorSha);
  const event = prior.editions.find(e => e.openDotaLeagueId===leagueId);
  assert.equal(event.name,policy.name);
  const registryPath = '.tools/tier-calendar-registry-current.json';
  const registry = await pinned(registryPath,prior.inputs[registryPath]);
  const catalog = await pinned('.tools/bo3-2025-panda-catalogue.json',catalogSha);
  const entry = catalog.rows.find(e => String(e.id)===edition);
  assert.deepEqual([entry.league,entry.name],policy.catalogEntry);
  const archivePins = Object.entries(prior.inputs).filter(([name]) => name.startsWith('.tools/bo3-historical-map-metadata-'));
  assert.equal(archivePins.length,3);
  const leagueMaps = (await Promise.all(archivePins.map(([p,h]) => pinned(p,h)))).flatMap(a => a.rows)
    .filter(m => String(m.leagueid)===leagueId);
  const archived = archivedReport ? JSON.parse(await readFile(archivedReport)) : null;
  const fullSchedule = archived ? archived.schedule : await pinned('.tools/bo3-2025-panda-'+edition+'.json',scheduleSha);
  assert.equal(sha(JSON.stringify(fullSchedule)+'\n'),scheduleSha);
  const scope = policy.selectScope?.(entry.stages,fullSchedule,leagueMaps,event);
  const maps = scope?.maps ?? leagueMaps;
  const meetings = scope?.meetings ?? fullSchedule;
  const formats = countStageFormats(meetings,event,stages,policy.timeZone,policy.includeBo1);
  const source = {leagueId,edition,name:event.name,stages:{total:stages.length,rows:scope?.stages ?? entry.stages},meetings};
  const review = reviewEdition(source,{leagueId,edition,stages},maps,{leagueId,candidateSeriesIds:[]},registry.inventory);
  assert(review.stages.every(s => !s.technicalBo3 && !s.unfinishedOrLate));
  const binding = policy.bindParallel ? await policy.bindParallel(review,maps,registry.inventory,archived,meetings) :
    {rows:bindCompleteSchedule(review,[],[],maps,registry.inventory)};
  const rows = binding.rows;
  for (const f of formats) assert.equal(rows.filter(r => r.stage===f.stageId).length,f.bo3);
  const mapIds = rows.flatMap(r => r.mapIds);
  assert.deepEqual([...mapIds].sort(),maps.filter(m => m.series_type===1).map(m => m.match_id).sort(),
    'Schedule and native BO3 map catalogue differ');
  const report = {format:policy.format,name:event.name,leagueId,edition,
    priorSha,catalogSha,scheduleSha,archivePins,cutoff:prior.cutoff,
    registrySha:prior.inputs[registryPath],registryObservedAt:registry.observedAt,stages:review.stages,formats,
    listed:meetings.total,playedBo3:rows.length,nativeMaps:mapIds.length,directlyExposed:rows.filter(r => r.directHit).length,
    rows,schedule:fullSchedule,independentlyAdmitted:0,registrationPerformed:false};
  if (scope) report.excludedStages=scope.excludedStages;
  if (policy.roundRobins) report.roundRobins = policy.roundRobins(meetings);
  if (binding.pairEvidence) report.pairEvidence = binding.pairEvidence;
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes),report.listed,report.playedBo3,report.nativeMaps,report.directlyExposed);
}
