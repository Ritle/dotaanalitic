import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {pinned,sha} from './bo3-premier-details.mjs';
import {sameIds} from './bo5-map-inventory.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {buildCatalogue,captureSchedules} from './bo5-first-map-catalogue.mjs';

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

// Timestamp strings retain PostgreSQL microseconds. This transaction never writes to the research or product DB.
export async function readObservations(connectionString){
  assert(connectionString,'DATABASE_URL required');
  const client=new pg.Client({connectionString,options:'-c default_transaction_read_only=on'});
  await client.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {rows:[{available}]}=await client.query("SELECT to_regclass('bo5_finalist_observations') IS NOT NULL AS available");
    if(!available)return {availability:'migration_086_missing',rows:[]};
    const {rows}=await client.query(`SELECT match_id::text AS "matchId",tournament_id::text AS stage,
      ARRAY[upper_team_id::text,lower_team_id::text] AS teams,schedule_sha AS "scheduleSha",bracket_sha AS "bracketSha",
      to_char(bracket_fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS fetched,
      to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded,
      to_char(scheduled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS scheduled
      FROM bo5_finalist_observations ORDER BY match_id`);
    return {availability:'available',rows};
  }finally{try{await client.query('ROLLBACK');}finally{await client.end();}}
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
  assert(output && !rest.length && (mode==='schedules'? !input && !digest : input && /^[0-9a-f]{64}$/.test(digest)));
  let body;
  if(mode==='schedules')body=await captureSchedules();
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
