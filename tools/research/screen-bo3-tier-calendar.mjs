import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {sha} from './research-inputs.mjs';

const cutoff='2026-11-23T12:42:00.000Z';
const indexPath='docs/evidence/s3-09-pc2-tier-calendar-index-20261207.json';
const archives=['bo3-historical-map-metadata-20261123.json','bo3-historical-map-metadata-20261123-r2.json','bo3-historical-map-metadata-20261123-r3.json'];
const fields=['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const id=value=>/^[1-9]\d*$/.test(String(value))&&(typeof value==='string'||Number.isSafeInteger(value))?String(value):null;
const unique=items=>new Set(items).size===items.length;
const time=Date.parse(cutoff)/1000;

/** Restrict this calculation to timing and the three separate provider ID spaces. */
export function inspectNativeGroups(rows,edition,registry){
  if(edition.openDotaLeagueId===null)return null;
  const start=Date.parse(edition.start+'T00:00:00Z')/1000,end=Date.parse(edition.end+'T00:00:00Z')/1000+86400;
  const groups=new Map(),maps=new Map();
  let bo3MapsWithoutSeriesId=0;
  for(const item of rows){
    if(id(item.leagueid)!==edition.openDotaLeagueId)continue;
    const at=Number(item.start_time);
    if(!Number.isSafeInteger(at)||at<start||at>=end)continue;
    const map=id(item.match_id),series=id(item.series_id);
    assert(map,'INVALID_NATIVE_MAP_ID');
    const row={map,series,format:item.series_type==null?null:Number(item.series_type),at,
      duration:item.duration==null?null:Number(item.duration)};
    if(maps.has(map)){assert.deepEqual(row,maps.get(map),'INCONSISTENT_NATIVE_METADATA');continue;}
    maps.set(map,row);
    if(series){
      const group=groups.get(series)??[];
      group.push(row);groups.set(series,group);
    }else if(row.format===1)bo3MapsWithoutSeriesId++;
  }
  const result={maps:maps.size,observedBo3Groups:0,bo3MapsWithoutSeriesId,withTwoOrThreeCompletedMapsBeforeCutoff:0,
    unresolvedOrOutsideCutoff:0,directMapHitGroups:0,directSeriesHitGroups:0,mapOrSeriesHitGroups:0,
    completeLookingGroupsWithoutDirectHit:0,meetingIdCoverage:null,fullDenominator:null};
  for(const [series,group] of groups){
    if(!group.some(m=>m.format===1))continue;
    result.observedBo3Groups++;
    const mapHit=group.some(m=>registry.mapIds.has(m.map)),seriesHit=registry.openDotaSeriesIds.has(series);
    result.directMapHitGroups+=Number(mapHit);
    result.directSeriesHitGroups+=Number(seriesHit);
    result.mapOrSeriesHitGroups+=Number(mapHit||seriesHit);
    if(group.length<2||group.length>3||group.some(m=>m.format!==1||!Number.isSafeInteger(m.duration)||
      m.duration<=0||m.at+m.duration>=time)){
      result.unresolvedOrOutsideCutoff++;continue;
    }
    result.withTwoOrThreeCompletedMapsBeforeCutoff++;
    if(!mapHit&&!seriesHit)result.completeLookingGroupsWithoutDirectHit++;
  }
  return maps.size?result:null;
}

export function screenPriorScope(report,tierCorrections){
  assert(unique(tierCorrections.map(c=>c.leagueId))&&tierCorrections.every(c=>c.tier!==1&&c.source));
  const removed=tierCorrections.map(c=>{
    const matches=report.editions.filter(e=>e.leagueId===c.leagueId);
    assert.equal(matches.length,1);
    return {...c,name:matches[0].name,played:matches[0].finishedBo3,maximum:matches[0].possible};
  });
  const played=report.combinedPlayed-removed.reduce((n,e)=>n+e.played,0);
  const maximum=report.combinedMaximum-removed.reduce((n,e)=>n+e.maximum,0);
  assert(played>0&&maximum>=0&&maximum<=played);
  return {initial:{played:report.combinedPlayed,maximum:report.combinedMaximum},removed,
    remainingPriorPanel:{played,maximum,minimumAbsolute:report.minimumSeries,
      shortfallAtLeast:Math.max(0,report.minimumSeries-maximum),
      requiredAtEightyPercent:Math.ceil(played*0.8),ratio:maximum/played,
      allRemainingEditionsCertifiedTierOne:false}};
}

async function main(){
  const [inventoryPath,output,...extra]=process.argv.slice(2);
  assert(inventoryPath&&output&&!extra.length,'Expected an ID-only registry snapshot and a new report path');
  const inputs={};
  async function load(path,expected){
    const bytes=await readFile(path),digest=sha(bytes);
    if(expected)assert.equal(digest,expected);
    inputs[path]=digest;
    return JSON.parse(bytes);
  }
  const replay=await load('docs/evidence/s3-09-bo3-2025-meeting-exposure.json','15283f91d4f5762c8b9b0d0ade9aa7a9f173bae7909483d1cdb7b12d4089a3bd');
  const [index,policy,prior,registry,nativeCatalogue,...mapArchives]=await Promise.all([
    load(indexPath),load('docs/evidence/s3-09-direct-elo-bo3-spec.json'),load('.tools/s309-bo3-independent-capacity-20261207-r1.json'),
    load(inventoryPath),load('.tools/bo3-opendota-edition-id-verified.json'),...archives.map(name=>load('.tools/'+name))
  ]);
  assert.equal(policy.scope.completedBefore,cutoff);
  assert.equal(index.complete,false);
  assert.equal(nativeCatalogue.endpoint,'https://api.opendota.com/api/leagues');
  assert.deepEqual(nativeCatalogue.matches.map(row=>row.id).sort(),['17417','17418','17419','17420','18359','18375','18920']);
  assert(nativeCatalogue.matches.every(row=>index.rows.some(e=>e.openDotaLeagueId===row.id)));
  assert(unique(index.rows.map(e=>e.name))&&unique(index.rows.flatMap(e=>e.openDotaLeagueId??[])));
  assert(registry.observedAt>=replay.registry.observedAt&&replay.registry.revisions.every(rev=>registry.revisions.includes(rev)),
    'REGISTRY_OLDER_THAN_PC1');
  for(const key of fields)assert(Array.isArray(registry.inventory[key])&&registry.inventory[key].every(x=>id(x)===x));
  const holdings=Object.fromEntries(fields.map(k=>[k,new Set(registry.inventory[k])]));
  const rows=mapArchives.flatMap(page=>page.rows);
  const editions=index.rows.map(e=>{
    const league=e.openDotaLeagueId,past=replay.editions.find(s=>s.leagueId===league),modern=prior.modern.find(s=>s.editionId===league);
    const native=inspectNativeGroups(rows,e,holdings);
    const candidateHits=past?.candidates.map(m=>({meetingId:m.meetingId,seriesId:m.seriesId,
      meeting:m.meetingId===null?null:holdings.pandaScoreMeetingIds.has(m.meetingId),series:holdings.openDotaSeriesIds.has(m.seriesId),
      map:m.mapIds.some(key=>holdings.mapIds.has(key)),priorStatus:m.status}))??null;
    let status;
    if(Date.parse(e.start)>=Date.parse(cutoff))status='after_cutoff';
    else if(Date.parse(e.end)+86400000>Date.parse(cutoff))status='crosses_cutoff_full_edition_not_eligible';
    else if(policy.scope.excludedDevelopmentEditionIds.includes(league))status='development_excluded';
    else if(league==='18988')status='prior_results_scope_unverified';
    else if(past)status='pc1_full_schedule_replayed';
    else if(modern)status='prior_modern_screen_zero';
    else if(league===null)status='main_provider_id_unresolved';
    else status=native?'native_metadata_without_complete_meeting_schedule':'edition_without_map_projection';
    return {...e,status,fullPlayedBo3:past?.finishedBo3??null,
      lastKnownUpper:past?.possible??modern?.withoutKnownOverlap??null,metadata:native,
      replayedCandidateRegistryHits:candidateHits};
  });
  const summary=Object.fromEntries([...Map.groupBy(editions,e=>e.status)].map(([k,v])=>[k,v.length]));
  const result={format:'bo3-tier-calendar-screen-v1',status:'partial_calendar_and_overlap_screen',cutoff,
    inputs:Object.fromEntries(Object.entries(inputs).sort()),sources:[index.source,nativeCatalogue.endpoint],completeGlobalCalendar:false,
    registry:{observedAt:registry.observedAt,revisionCount:registry.revisions.length,revisions:registry.revisions},
    priorPanel:screenPriorScope(replay,index.tierCorrections),calendar:{editions:editions.length,summary,
      tierTwoComparators:index.excludedCalendarComparators,protectionNotes:index.protectionNotes},
    editions,newVerifiedCandidates:0,independentlyAdmitted:0,registrationPerformed:false,scoringPerformed:false};
  const bytes=JSON.stringify(result,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(bytes),editions:editions.length,summary,priorPanel:result.priorPanel.remainingPriorPanel,
    independentlyAdmitted:0,completeGlobalCalendar:false}));
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main();
