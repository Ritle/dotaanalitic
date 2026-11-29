import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {CatalogIdSchema} from '../../packages/contracts/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {sameIds} from './bo5-map-inventory.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {buildCatalogue,captureSchedules} from './bo5-first-map-catalogue.mjs';
import {auditExpectedFives,lineupAudit} from './bo5-lineup-readiness.mjs';

export function auditTiming(pair,clock){
  if(!pair)return {status:'no_observation',marginUs:null};
  const recorded=evidenceMicros(pair.recorded);
  assert(evidenceMicros(pair.fetched)<=recorded && recorded<evidenceMicros(pair.scheduled),'invalid observation clocks');
  if(!clock?.firstMapAt || !clock.firstMap)return {status:'clock_unverified',marginUs:null};
  if(pair.matchId!==clock.matchId || pair.stage!==clock.stage)
    return {status:'identity_conflict',marginUs:null};
  if(clock.teams.length<2)return {status:'identity_unverified',marginUs:null};
  if(pair.teams.length!==2 || !sameIds(pair.teams,clock.teams))return {status:'identity_conflict',marginUs:null};
  const margin=evidenceMicros(clock.firstMapAt)-recorded;
  return {status:margin>0n?'before_first_map':'late',marginUs:String(margin)};
}

export async function readSnapshot(connectionString,read){
  assert(connectionString,'DATABASE_URL required');
  const client=new pg.Client({connectionString,options:'-c default_transaction_read_only=on'});
  await client.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await read(client);
  }finally{try{await client.query('ROLLBACK');}finally{await client.end();}}
}

// Timestamp strings retain PostgreSQL microseconds.
export function readObservations(connectionString){
  return readSnapshot(connectionString,async client=>{
    const {rows:[{available}]}=await client.query("SELECT to_regclass('bo5_finalist_observations') IS NOT NULL AS available");
    if(!available)return {availability:'migration_086_missing',rows:[]};
    const {rows}=await client.query(`SELECT match_id::text AS "matchId",tournament_id::text AS stage,
      ARRAY[upper_team_id::text,lower_team_id::text] AS teams,schedule_sha AS "scheduleSha",bracket_sha AS "bracketSha",
      to_char(bracket_fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS fetched,
      to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded,
      to_char(scheduled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS scheduled
      FROM bo5_finalist_observations ORDER BY match_id`);
    return {availability:'available',rows};
  });
}

export function readDatabaseTiming(connectionString,{lineups=false}={}){
  return readSnapshot(connectionString,async client=>{
    const base={format:lineups?'bo5-database-lineups-v1':'bo5-database-first-map-timing-v1'};
    const {rows:[{available}]}=await client.query("SELECT to_regclass('bo5_finalist_timing') IS NOT NULL AS available");
    if(!available)return {...base,availability:'migration_088_missing',counts:null,rows:[]};
    const {rows}=await client.query(`SELECT match_id::text AS "matchId", tournament_id::text AS stage,
      CASE WHEN upper_team_id IS NOT NULL THEN ARRAY[upper_team_id::text,lower_team_id::text] END AS teams,
      edition_id::text AS edition, first_map_id::text AS "firstMap", native_series_id::text AS "nativeSeries",
      to_char(scheduled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS scheduled,
      to_char(bracket_fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS fetched,
      to_char(pair_recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded,
      to_char(first_map_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "firstMapAt",
      to_char(clock_recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "clockRecordedAt",
      schedule_sha AS "scheduleSha", bracket_sha AS "bracketSha", scope_sha AS "scopeSha", evidence_sha AS "clockEvidenceSha",
      status, eligible, margin_us::text AS "marginUs"
      FROM bo5_finalist_timing ORDER BY match_id`);
    const counts={meetings:rows.length,verifiedClocks:0,recordedPairs:0,beforeFirstMap:0,late:0,clockUnverified:0,
      identityUnverified:0,identityConflict:0,noObservation:0,invalidObservationClock:0};
    const keyByStatus={before_first_map:'beforeFirstMap',late:'late',clock_unverified:'clockUnverified',
      identity_unverified:'identityUnverified',identity_conflict:'identityConflict',no_observation:'noObservation',
      invalid_observation_clock:'invalidObservationClock'};
    for(const row of rows){
      if(row.firstMap!==null)counts.verifiedClocks++;
      if(row.teams!==null)counts.recordedPairs++;
      assert(keyByStatus[row.status],'unknown timing status');
      counts[keyByStatus[row.status]]++;
    }
    if(lineups){
      counts.readyLineups=0;
      for(const row of rows){
        row.lineups=await lineupAudit(client,row);
        if(row.lineups.status==='ready')counts.readyLineups++;
      }
    }
    return {...base,availability:'available',counts,rows};
  });
}

export function readArchiveLineupCoverage(connectionString, catalogue) {
  assert.equal(catalogue.format, 'bo5-bound-map-clocks-v1');
  assert.equal(new Set(catalogue.rows.map(row => row.matchId)).size, catalogue.rows.length, 'duplicate meeting');
  const hasId = value => CatalogIdSchema.safeParse(value).success;
  const verified = catalogue.rows.filter(row => row.firstMapAt && hasId(row.firstMap));
  const scoped = verified.filter(row => hasId(row.matchId) && hasId(row.stage) && row.teams?.length === 2 &&
    row.teams.every(hasId) && row.teams[0] !== row.teams[1]);
  return readSnapshot(connectionString, async client => {
    const rows = [];
    const counts = {
      catalogueFinals: catalogue.rows.length,
      verifiedStarts: verified.length,
      checkedFinals: scoped.length,
      bothFivesReady: 0,
      noStageRosterSaved: 0,
      stageRosterSavedOnlyAfterCutoff: 0,
      finalsByTeamStatus: {},
      teamsByStatus: {},
    };
    for (const clock of scoped) {
      const lineups = await auditExpectedFives(client, clock);
      if (lineups.status === 'ready') counts.bothFivesReady++;
      if (lineups.basis === 'tournament_registration') {
        if (!lineups.roster) counts.noStageRosterSaved++;
        else if (evidenceMicros(lineups.roster.recorded) >= evidenceMicros(clock.firstMapAt))
          counts.stageRosterSavedOnlyAfterCutoff++;
      }
      const statuses = lineups.teams.map(team => team.status);
      for (const status of statuses) counts.teamsByStatus[status] = (counts.teamsByStatus[status] ?? 0) + 1;
      for (const status of new Set(statuses))
        counts.finalsByTeamStatus[status] = (counts.finalsByTeamStatus[status] ?? 0) + 1;
      const {matchId, stage, edition, firstMap, firstMapAt} = clock;
      rows.push({matchId, stage, edition, firstMap, firstMapAt, lineups});
    }
    return {format:'bo5-archive-lineup-cohort-v1', pairTiming:'not_assessed', counts, rows};
  });
}

export function report(catalogue,observations){
  assert.equal(catalogue.format,'bo5-bound-map-clocks-v1');
  const clocks=new Map(catalogue.rows.map(r=>[r.matchId,r]));
  const pairs=new Map(observations.rows.map(r=>[r.matchId,r]));
  assert(clocks.size===catalogue.rows.length && pairs.size===observations.rows.length,'duplicate meeting');
  const rows=Array.from(new Set([...clocks.keys(),...pairs.keys()]),id=>{
    const clock=clocks.get(id)??null,pair=pairs.get(id)??null;
    const verdict=observations.availability==='migration_086_missing'?{status:'database_unavailable',marginUs:null}:auditTiming(pair,clock);
    const scheduled=pair?.scheduled??clock?.scheduled;
    const scheduleDeltaUs=scheduled && clock?.firstMapAt?String(evidenceMicros(clock.firstMapAt)-evidenceMicros(scheduled)):null;
    return {matchId:id,clock,pair,scheduleDeltaUs,...verdict};
  });
  const receipt=catalogue.archiveReceipt,clock=clocks.get(receipt.matchId);
  const cutoff=evidenceMicros(clock.firstMapAt);
  const readable=observations.availability!=='migration_086_missing';
  return {format:'bo5-first-map-timing-audit-v1',observations:observations.availability,
    archiveReceipt:{...receipt,firstMapAt:clock.firstMapAt,fetchedBeforeMap:evidenceMicros(receipt.bracketFetched)<cutoff,
      providerDifferenceUs:String(evidenceMicros(receipt.providerFirstMapAt)-cutoff)},
    counts:{meetings:rows.length,verifiedClocks:rows.filter(r=>r.clock?.firstMapAt).length,
      earlierThanScheduled:rows.filter(r=>r.scheduleDeltaUs!==null && BigInt(r.scheduleDeltaUs)<0n).length,
      recordedPairs:readable?pairs.size:null,beforeFirstMap:readable?rows.filter(r=>r.status==='before_first_map').length:null,
      late:readable?rows.filter(r=>r.status==='late').length:null},
    rows};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [mode,output,input,digest,...rest]=process.argv.slice(2);
  const databaseOnly=['database-live','database-lineups'].includes(mode);
  assert(output && !rest.length && (mode==='schedules'||databaseOnly ? !input && !digest : input && /^[0-9a-f]{64}$/.test(digest)));
  let body;
  if(mode==='schedules')body=await captureSchedules();
  else if(databaseOnly)body=await readDatabaseTiming(process.env.DATABASE_URL,{lineups:mode==='database-lineups'});
  else if(mode==='archive-lineups'){
    const clock=await pinned(input,digest);
    assert(clock.format==='bo5-final-clock-review-v1' && clock.status==='verified' &&
      clock.match===clock.matchId && clock.teams.length===2 && new Set(clock.teams).size===2,'verified BO5 clock required');
    body={format:'bo5-archive-lineup-coverage-v1',clockSha:digest,matchId:clock.matchId,stage:clock.stage,
      firstMapAt:clock.firstMapAt,pairTiming:'not_assessed',lineups:await readSnapshot(process.env.DATABASE_URL,
        client=>auditExpectedFives(client,clock))};
  }
  else if(mode==='archive-lineup-cohort'){
    const catalogue=await pinned(input,digest);
    body={...await readArchiveLineupCoverage(process.env.DATABASE_URL,catalogue),catalogueSha:digest};
  }
  else if(mode==='catalogue')body=await buildCatalogue(input,digest);
  else {
    assert(['archive','database'].includes(mode));
    const catalogue=await pinned(input,digest);
    const observations=mode==='database'?await readObservations(process.env.DATABASE_URL):{availability:'archive_without_worker_snapshots',rows:[]};
    body={...report(catalogue,observations),catalogueSha:digest};
  }
  const bytes=JSON.stringify(body,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});console.log(sha(bytes));
}
