import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {SchedulePageCacheDataSchema,schedulePageEndpoint} from '../../packages/contracts/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {upcomingBo5Node} from './bo5-finalist-routes.mjs';

const prefix='.tools/';
const archivePin=[prefix+'bo5-inventory-20261128/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'];
const clockPin=[prefix+'s3-09-bo5-temporal-bracket.json','20fb9d62eb47507d36a473ca189587437ac2fc15bf1dcf61d4d318284c5e7235'];
const winPin=['tools/research/bo3-1win-valve-archive.json','334acbe9e402729d5925eb5bc60cbb55912008da16e632a32437fc53ebfbc45d'];
const blastSchedulePin=['docs/evidence/s3-09-blast-ix-collected-upcoming.json','cec0799e72ef4af54440bb074b3d3320831e05a59cc8b67ec4119af280d8a1c4'];
const blastReceiptPin=[prefix+'bo3-provider-watch-1816499/115-valve.json','68ef031cf24eeda69800d56d1e756a04192661bc5e9675ef3a5994511bf544c5'];

const before=(left,right)=>Boolean(left && right && evidenceMicros(left)<evidenceMicros(right));
export function beforeCutoff(page,cutoff) {
  return before(page.fetched,cutoff) && before(page.recorded,cutoff);
}

export function projectPage(row) {
  assert.equal(sha(row.snapshot_text),row.snapshot_sha256);
  const {source,data}=SchedulePageCacheDataSchema.parse(JSON.parse(row.snapshot_text));
  assert.equal(source.endpoint,schedulePageEndpoint(row.page));
  assert.equal(source.payloadSha256,row.source_payload_sha256);
  assert.equal(evidenceMicros(source.fetchedAt),evidenceMicros(row.fetched));
  assert(evidenceMicros(row.fetched)<=evidenceMicros(row.recorded));
  const matches=data.filter(m=>m.seriesBestOf===5).map(m=>{
    assert.equal(m.status,'not_started');
    const teams=m.opponents.map(t=>t.providerTeamId);
    assert.equal(new Set(teams).size,teams.length);
    return {id:m.providerMatchId,name:m.name,scheduled:m.scheduledAt,league:m.league,edition:m.eventSeries,
      stage:m.tournament,bestOf:m.seriesBestOf,teams:m.opponents};
  });
  return {page:row.page,id:row.id,sha:row.snapshot_sha256,sourceSha:source.payloadSha256,
    fetched:row.fetched,recorded:row.recorded,matches};
}

async function capturePages() {
  const client=new pg.Client({connectionString:process.env.DATABASE_URL,options:'-c default_transaction_read_only=on'});
  await client.connect();
  try {
    const {rows}=await client.query(`WITH pages AS (
      SELECT 1 AS page,id,snapshot_sha256,source_payload_sha256,snapshot_text,source_fetched_at,recorded_at
      FROM upcoming_source_observations WHERE cache_key='schedule'
      UNION ALL SELECT page,id,snapshot_sha256,source_payload_sha256,snapshot_text,source_fetched_at,recorded_at
      FROM upcoming_page_observations)
      SELECT page,id::text,snapshot_sha256,source_payload_sha256,snapshot_text,
        to_char(source_fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS fetched,
        to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded
      FROM pages ORDER BY recorded_at,page,pages.id`);
    return rows.map(projectPage);
  } finally {await client.end();}
}

async function capture() {
  const [pages,targets,archive,win,blastSchedule,watch]=await Promise.all([
    capturePages(),...[clockPin,archivePin,winPin,blastSchedulePin,blastReceiptPin].map(pin=>pinned(...pin))]);
  const historic=[];
  for(const {series,league,edition,start} of targets.rows) {
    const path=prefix+'bo5-inventory-20261128/league-'+league+'.json';
    const receipt=await pinned(path,archive.inputs[path]);
    assert.equal(String(receipt.league),league);
    historic.push({series,league,edition,start,bracketFetched:receipt.source.fetchedAt??null,receiptSha:archive.inputs[path]});
  }
  assert.equal(new Set(historic.map(r=>r.series)).size,18);
  const fullValve=await pinned(win.valve.path,win.valve.sha256);
  const unique=upcomingBo5Node(fullValve);
  const scope=win.scopes[0];
  assert.equal(String(fullValve.info.league_id),scope.openDotaLeagueId);
  const finals=fullValve.series_infos.filter(s=>s.series_type===2);
  assert(finals.length===1 && unique && finals[0].series_id===unique.target.series_id);
  const firstMap=String(finals[0].match_ids[0]);
  const metadata=await pinned(win.metadata.path,win.metadata.sha256);
  const clock=metadata.rows.filter(m=>String(m.match_id)===firstMap);
  assert(clock.length===1 && String(clock[0].series_id)===String(unique.target.series_id) &&
    String(clock[0].leagueid)===scope.openDotaLeagueId && clock[0].series_type===2 && Number(clock[0].start_time)>0);
  const matching=[...new Set(pages.flatMap(p=>p.matches.filter(m=>m.edition?.providerEventSeriesId===scope.editionId &&
    m.league.providerLeagueId===scope.pandaLeagueId && /^grand final\b/i.test(m.name)).map(m=>m.id)))];
  assert.equal(matching.length,1,'ambiguous grand final for cross-provider clock');
  const firstMapAt=new Date(Number(clock[0].start_time)*1000).toISOString();
  const winClock={id:matching[0],firstMap,firstMapAt,series:String(unique.target.series_id),league:scope.openDotaLeagueId,
    basis:'edition_and_unique_grand_final',scopeSha:winPin[1],metadataSha:win.metadata.sha256,bracketSha:win.valve.sha256,
    bracketFetched:win.valve.fetchedAt};
  assert(watch.status===200 && watch.route==='valve' && watch.url.endsWith('league_id=20208&delay_seconds=0'));
  const blastValve=await pinned(prefix+'bo3-provider-watch-1816499/'+watch.sha256+'.body',watch.sha256);
  assert.equal(blastValve.info.league_id,20208);
  const blast=upcomingBo5Node(blastValve);
  assert(blast && blast.route.kind==='double_elimination' && !blast.target.has_started);
  const rows=blastSchedule.edition.rows.filter(m=>m.bestOf===5);
  assert(rows.length===1 && rows[0].editionId==='11187' && rows[0].status==='not_started');
  const blastGrid={fixture:rows[0],scheduleFetched:blastSchedule.edition.fetchedAt,scheduleSha:blastSchedulePin[1],
    league:'20208',node:blast.target.node_id,receiptSha:blastReceiptPin[1],bracketSha:watch.sha256,bracketFetched:watch.at,
    nativeTeams:[blast.target.team_id_1,blast.target.team_id_2].filter(id=>id>0).map(String),
    feeders:blast.route.feeders.map(([n,route])=>({route,node:n.node_id,completed:n.is_completed}))};
  const supplemental=[];
  for(const folder of ['s304-registration-preflight-sources-r1','s304-collection-live-preflight-sources-r1']) {
    for(let page=1;page<=5;page++) {
      const path=prefix+folder+'/pandascore-page-'+page+'.json';
      const bytes=await readFile(path);
      const {source,data}=SchedulePageCacheDataSchema.parse(JSON.parse(bytes));
      assert.equal(source.endpoint,schedulePageEndpoint(page));
      supplemental.push({path,sha:sha(bytes),fetched:source.fetchedAt,sourceSha:source.payloadSha256,
        matches:data.filter(m=>m.seriesBestOf===5 && m.status==='not_started').map(m=>({
          id:m.providerMatchId,scheduled:m.scheduledAt,teams:m.opponents.map(t=>t.providerTeamId)}))});
    }
  }
  return {format:'bo5-prestart-input-v1',protocol:'2b77e96',clockPin,archivePin,pages,supplemental,historic,winClock,blastGrid};
}

export function reviewMeeting(id,observations,clock=null) {
  const eligible=observations.filter(({page,match})=>beforeCutoff(page,match.scheduled));
  const strict=observations.filter(({page})=>beforeCutoff(page,clock));
  const detail=({page,match})=>({id:page.id,page:page.page,recorded:page.recorded,scheduled:match.scheduled,
    name:match.name,teams:match.teams,stage:match.stage});
  const latest=eligible.at(-1);
  return {id,league:observations[0].match.league,edition:observations[0].match.edition,
    observations:observations.length,beforeSchedule:eligible.length,last:latest?detail(latest):null,
    bothBeforeSchedule:eligible.some(r=>r.match.teams.length===2),firstMapAt:clock,
    beforeMap:clock?strict.length:null,bothBeforeMap:clock?strict.some(r=>r.match.teams.length===2):null};
}

export function review(input) {
  assert(input.format==='bo5-prestart-input-v1' && input.pages.length);
  const {pages,winClock,blastGrid}=input;
  assert(pages.every((p,i)=>i===0||evidenceMicros(pages[i-1].recorded)<=evidenceMicros(p.recorded)));
  const grouped=Map.groupBy(pages.flatMap(page=>page.matches.map(match=>({match,page}))),r=>r.match.id);
  const meetings=Array.from(grouped,([id,rows])=>reviewMeeting(id,rows,id===winClock.id?winClock.firstMapAt:null));
  const blast=meetings.find(r=>r.id===blastGrid.fixture.matchId);
  assert(blast?.edition?.providerEventSeriesId===blastGrid.fixture.editionId && blast.last?.stage.providerTournamentId===blastGrid.fixture.stageId);
  assert(before(blastGrid.bracketFetched,blast.last.scheduled) && !blastGrid.nativeTeams.length &&
    blastGrid.feeders.length===2 && blastGrid.feeders.every(f=>f.completed===false));
  assert(!before(winClock.bracketFetched,winClock.firstMapAt),'new timely 1win bracket requires review');
  for(const meeting of meetings) {
    meeting.routeStatus=meeting.id===blast.id?'feeder_matches_pending':
      meeting.id===winClock.id?'grid_fetched_after_start':'no_bound_grid_in_review';
    meeting.blockers=[meeting.routeStatus];
    if(!meeting.firstMapAt) meeting.blockers.push('first_map_clock_unverified');
    if(!meeting.bothBeforeSchedule) meeting.blockers.push('schedule_pair_missing');
  }
  const supplementalMatches=input.supplemental.flatMap(p=>p.matches.filter(m=>before(p.fetched,m.scheduled)));
  const historic=input.historic.map(r=>({...r,schedulePagesBefore:pages.filter(p=>beforeCutoff(p,r.start)).length,
    bracketStatus:!r.bracketFetched?'undated':before(r.bracketFetched,r.start)?'before_start':'late'}));
  return {format:'bo5-prestart-audit-v1',registration:'2b77e96',independent:false,deployable:false,
    schedule:{pages:pages.length,first:pages[0].recorded,last:pages.at(-1).recorded,meetings:meetings.length,
      withBothBeforeSchedule:meetings.filter(r=>r.bothBeforeSchedule).length,
      withClock:meetings.filter(r=>r.firstMapAt).length,withBothBeforeVerifiedClock:meetings.filter(r=>r.bothBeforeMap===true).length},
    supplemental:{pages:input.supplemental.length,seen:[...new Set(supplementalMatches.map(m=>m.id))],
      bothTeams:[...new Set(supplementalMatches.filter(m=>m.teams.length===2).map(m=>m.id))]},
    historic,meetings,winClock,blastGrid};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [action,output,input,digest,...rest]=process.argv.slice(2);
  assert(output && !rest.length);
  let body;
  if(action==='capture' && !input && !digest) body=await capture();
  else {
    assert(action==='review' && input && digest);
    body={...review(await pinned(input,digest)),inputSha:digest};
  }
  const bytes=JSON.stringify(body,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
