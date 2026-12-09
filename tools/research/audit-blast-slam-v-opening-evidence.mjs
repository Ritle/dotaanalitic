import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {pinned, readSnapshot, sha} from './research-inputs.mjs';

const league='17420', edition=9889;
const reportDir='.tools/epl-monitor-preparation/';
const inputs={
  pc1:['docs/evidence/s3-09-bo3-2025-meeting-exposure.json','15283f91d4f5762c8b9b0d0ade9aa7a9f173bae7909483d1cdb7b12d4089a3bd'],
  retry:[reportDir+'pc1-bo3-20261210-id-screen.json','88e451f25a323f23b2be3384aeddc678cddfb0625ba869b762218772fcee19a7'],
  scope:[reportDir+'bo3-whole-edition-capacity-final.json','901c8edae10b77ae1914f3295c8e2dd5287501909e28d8ebc5b6244a357fe166'],
  schedule:['.tools/bo3-2025-panda-9889.json','2ff36aca4a62de854fbf9c278e950b709b41e3772f655f4fc4f403deee7d4eed'],
  native:['.tools/bo3-historical-map-metadata-20261123-r2.json','386fba6080da92a2a60f7ce456f68b22ef687c952e797baa68fc8ece9422fded'],
  archive:['../../docs/evidence/s3-09-slam-v-membership.json.gz','370d07d31c01ca414b6f6bfd1a31eb667b895978c339b13e42bee0e2bb137225']
};
const databases=['dota_analytics_current','pc2_epl_playin_bo3'];
const id=v=>typeof v==='string' && /^[1-9]\d{0,18}$/.test(v);
const pos=v=>Number.isSafeInteger(v) && v>=0;
const sort=v=>[...v].sort();
const one=(items,p)=>{const a=items.filter(p);assert.equal(a.length,1,'expected one binding');return a[0];};
const time=n=>new Date(Number(n)*1000).toISOString();
const extract=rows=>rows.map(r=>({meetingId:r.meetingId,openingMapId:r.openingMapId,teamIds:r.teamIds,cutoff:r.cutoff}));

export function bindOpening(candidate, schedule, archive, mapIndex) {
  const {meetingId,seriesId,mapIds}=candidate;
  assert([meetingId,seriesId,...mapIds].every(id) && [2,3].includes(mapIds.length) &&
    new Set(mapIds).size===mapIds.length,'invalid map membership');
  const scheduled=one(schedule.rows,r=>String(r.id)===meetingId);
  const fixture=one(archive.fixtures.data,r=>String(r.id)===meetingId);
  assert(scheduled.status==='finished' && scheduled.format===3 && scheduled.forfeit===false &&
    fixture.status==='finished' && fixture.bestOf===3 && fixture.forfeit===false,'not a finished playable BO3');
  assert.equal(String(scheduled.stage),String(fixture.stageId));
  const order=one(archive.valve.data.nodes,r=>String(r.series)===seriesId).maps.map(String);
  const nativeList=one(archive.valve.data.series,r=>String(r.id)===seriesId).maps.map(String);
  assert.deepEqual(sort(order),sort(mapIds),'node map set differs');
  assert.deepEqual(sort(nativeList),sort(mapIds),'series map set differs');
  const maps=mapIds.map(mapId=>{
    const a=one(archive.maps.data,m=>String(m.match_id)===mapId);
    const b=one(mapIndex.rows,m=>String(m.match_id)===mapId && String(m.leagueid)===league);
    assert.equal(String(a.series_id),seriesId);
    assert.equal(String(b.series_id),seriesId);
    assert.equal(String(a.start_time),String(b.start_time),'native start differs');
    const teams=sort([String(a.radiant_team_id),String(a.dire_team_id)]);
    assert(teams.every(id)&&teams[0]!==teams[1]);
    return {mapId,seconds:Number(b.start_time),teams};
  }).sort((a,b)=>a.seconds-b.seconds);
  assert(maps.every((m,i)=>Number.isSafeInteger(m.seconds)&&m.seconds>0&&(!i||m.seconds>maps[i-1].seconds)));
  assert.deepEqual(order,maps.map(m=>m.mapId),'node ordering differs from start clock');
  assert(maps.every(m=>JSON.stringify(m.teams)===JSON.stringify(maps[0].teams)),'opponents change within series');
  const game=one(scheduled.games,g=>g.position===1);
  assert.equal(game.status,'finished');
  const cutoff=time(maps[0].seconds), pandaStarted=Date.parse(game.beginAt), other=Date.parse(fixture.firstStart);
  assert(Number.isFinite(pandaStarted)&&Number.isFinite(other),'missing schedule first-map clock');
  return {meetingId,seriesId,stageId:String(scheduled.stage),openingMapId:maps[0].mapId,
    teamIds:maps[0].teams,cutoff,pandaObservedFirstGameAt:game.beginAt,nativeNodeOrder:true};
}

async function targets() {
  const data=await Promise.all(Object.entries(inputs).map(async([key,[path,digest]])=>{
    if(key!=='archive')return [key,await pinned(path,digest)];
    const b=await readFile(path); assert.equal(sha(b),digest); return [key,JSON.parse(gunzipSync(b))];
  }));
  const {pc1,retry,scope,schedule,native,archive}=Object.fromEntries(data);
  const event=one(pc1.editions,e=>e.leagueId===league && e.edition===edition);
  const coverage=one(scope.editions,e=>e.leagueId===league&&e.edition===String(edition));
  const selected=retry.rows.filter(r=>r.editionId===league&&r.status==='no_recorded_overlap');
  assert.equal(selected.length,7);
  assert.equal(coverage.linked,selected.length);
  assert.equal(coverage.played,event.finishedBo3);
  assert.equal(schedule.rows.length,event.listed);
  return {rows:selected.map(x=>{
    const r=one(event.candidates,c=>c.meetingId===x.meetingId);
    assert.equal(r.seriesId,x.seriesId);
    assert.deepEqual(sort(r.mapIds),sort(x.mapIds));
    return bindOpening(r,schedule,archive,native);
  }),archiveClocks:Object.fromEntries(Object.entries(archive).map(([k,v])=>[k,v.fetchedAt]))};
}

const countQuery=`
WITH target AS (
  SELECT x.* FROM jsonb_to_recordset($1::jsonb) AS x("meetingId" text,"openingMapId" bigint,"teamIds" bigint[],cutoff timestamptz)
)
SELECT "meetingId",
  EXISTS (SELECT 1 FROM matches m WHERE m.id=t."openingMapId") AS "localOpeningMapPresent",
  (SELECT count(*)::int FROM match_players p WHERE p.match_id=t."openingMapId" AND p.source_account_id IS NOT NULL
    AND (p.player_slot BETWEEN 0 AND 4 OR p.player_slot BETWEEN 128 AND 132)) AS "localNumericOpeningSlots",
  (SELECT count(*)::int FROM provider_ingest_receipts r WHERE r.provider='opendota' AND r.provider_match_id=t."openingMapId"::text) AS "localOpeningReceiptCount",
  (SELECT count(*)::int FROM v1_schedule_targets s WHERE s.provider_match_id=t."meetingId"::bigint
    AND s.recorded_at<t.cutoff) AS "earlierSavedMeetingSelections",
  ARRAY(SELECT (SELECT count(DISTINCT p.player_id)::int FROM team_roster_periods p JOIN teams u ON u.id=p.team_id
    WHERE u.opendota_team_id=n AND p.verified AND p.known_at<t.cutoff AND p.observed_at<t.cutoff
    AND p.valid_from<=t.cutoff AND (p.valid_to IS NULL OR p.valid_to>t.cutoff))
    FROM unnest(t."teamIds") WITH ORDINALITY AS side(n,seq) ORDER BY seq) AS "earlierDatedTeamMembers",
  ARRAY(SELECT (SELECT count(*)::int FROM expected_roster_catalogue_bindings b JOIN teams u ON u.id=b.team_id
    WHERE u.opendota_team_id=n AND b.recorded_at<t.cutoff)
    FROM unnest(t."teamIds") WITH ORDINALITY AS side(n,seq) ORDER BY seq) AS "earlierRosterBindings"
FROM target t ORDER BY "meetingId"::bigint`;

async function capture(file,rows) {
  const local=new URL(process.env.DATABASE_URL);
  assert.equal(local.pathname,'/'+databases[0]);
  assert(['127.0.0.1','localhost','[::1]'].includes(local.hostname),'local databases only');
  const sources={};
  for(const name of databases) {
    const url=new URL(local); url.pathname='/'+name;
    sources[name]=await readSnapshot(url.href,async c=>{
      const result=await c.query(countQuery,[JSON.stringify(extract(rows))]);
      return result.rows;
    },{connectionTimeoutMillis:10000,statement_timeout:20000});
  }
  await writeFile(file,JSON.stringify({targetsSha256:sha(JSON.stringify(extract(rows))),sources},null,2)+'\n',{flag:'wx'});
}

export function evidenceStatus(sources) {
  for(const row of sources) {
    assert(typeof row.localOpeningMapPresent==='boolean'&&
      [row.localNumericOpeningSlots,row.localOpeningReceiptCount,row.earlierSavedMeetingSelections].every(pos));
    assert([row.earlierDatedTeamMembers,row.earlierRosterBindings].every(x=>x.length===2&&x.every(pos)));
  }
  const retrospectiveSource=sources.some(x=>x.localNumericOpeningSlots>0||x.localOpeningReceiptCount>0);
  const earlierSource=sources.some(x=>x.earlierSavedMeetingSelections>0||
    x.earlierDatedTeamMembers.some(Boolean)||x.earlierRosterBindings.some(Boolean));
  return {openingEvidence:retrospectiveSource?'unreviewed_local_metadata':'not_found_in_checked_sources',
    earlierLineupEvidence:earlierSource?'unreviewed_earlier_metadata':'not_found_in_checked_sources',
    verifiedOpeningLineup:false,confirmedKnownBeforeStart:false,historyPerPlayer:null,
    historyStatus:'not_countable_without_a_verified_lineup'};
}

async function screen(file,out,set) {
  const bytes=await readFile(file), cap=JSON.parse(bytes);
  const {rows,archiveClocks}=set;
  assert.equal(cap.targetsSha256,sha(JSON.stringify(extract(rows))));
  assert.deepEqual(Object.keys(cap.sources),databases);
  for(const list of Object.values(cap.sources))assert.deepEqual(sort(list.map(x=>x.meetingId)),sort(rows.map(x=>x.meetingId)));
  const report={format:'bo3-slam-v-opening-evidence-audit-v1',leagueId:league,editionId:String(edition),
    inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,v]])=>[k,v])),captureSha256:sha(bytes),archiveClocks,
    rows:rows.map(r=>{
      const evidence=Object.fromEntries(databases.map(n=>[n,one(cap.sources[n],x=>x.meetingId===r.meetingId)]));
      return {...r,localEvidence:evidence,...evidenceStatus(Object.values(evidence))};
    }),candidateSeries:rows.length,verifiedOpeningLineups:0,verifiedBeforeStart:0,playerHistoryEvaluable:0,
    independentlyAdmitted:0,targetOutcomesRead:false,registrationPerformed:false,scoringPerformed:false};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,json,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(json),candidateSeries:report.candidateSeries,
    rows:report.rows.map(r=>[r.meetingId,r.openingEvidence,r.earlierLineupEvidence,r.historyPerPlayer])}));
}

async function main() {
  const [mode,file,out,...extra]=process.argv.slice(2);
  assert(file&&!extra.length&&((mode==='capture'&&!out)||(mode==='screen'&&out)),'capture ID_FILE | screen ID_FILE OUTPUT');
  const set=await targets();
  if(mode==='capture')await capture(file,set.rows);else await screen(file,out,set);
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main().catch(e=>{
  console.error(e.name==='AssertionError'?e.message:/^[A-Z0-9_]{2,24}$/.test(e.code??'')?e.code:'SLAM V evidence audit failed');
  process.exitCode=1;
});
