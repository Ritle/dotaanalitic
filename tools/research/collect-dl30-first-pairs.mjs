import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {link,mkdir,readFile,rename,unlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {SCHEDULE_MAX_AGE_MS,scheduleFreshnessReason} from '../../packages/contracts/dist/index.js';
import {createDatabase} from '../../packages/db/dist/index.js';
import {UpcomingService} from '../../apps/api/dist/modules/upcoming/service.js';
import {readSnapshot} from './bo5-first-map-timing.mjs';
import {attachHistory,loadPreparationHistory,readScheduleInputs} from './prepare-dl30-upcoming-bo3.mjs';

const journal = '.tools/dl30-first-pairs';
const validId = id=>typeof id==='string' && /^[1-9]\d{0,18}$/.test(id);

// Find every future pair on the current page, then recover its earliest fresh pre-start
// observation. Sorting the provider IDs makes a side-order change the same pair.
export async function findFirstPairs(db, replayPage=null) {
  const {rows:[page]} = await db.query(`SELECT id,
      to_char(source_fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS fetched,
      to_char((CASE WHEN $1::bigint IS NULL THEN transaction_timestamp() ELSE recorded_at END)
        AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked
    FROM upcoming_source_observations WHERE cache_key='schedule' AND ($1::bigint IS NULL OR id=$1)
    ORDER BY recorded_at DESC,id DESC LIMIT 1`,[replayPage]);
  if (!page) return {pageId:null,pairs:[],reason:'schedule_missing'};
  const freshness = scheduleFreshnessReason(page.fetched,page.checked);
  if (freshness) return {pageId:page.id,pairs:[],reason:freshness};
  const {rows} = await db.query(`WITH observations AS (
    SELECT o.provider_match_id,o.schedule_observation_id,o.scheduled_at,o.observed_at,
      least((opponents->0->>'providerTeamId')::bigint,(opponents->1->>'providerTeamId')::bigint) AS a,
      greatest((opponents->0->>'providerTeamId')::bigint,(opponents->1->>'providerTeamId')::bigint) AS b
    FROM bo3_readiness_observations o JOIN upcoming_source_observations s ON s.id=o.schedule_observation_id
    WHERE o.provider_tournament_id=22545 AND o.provider_edition_id=11243
      AND jsonb_array_length(opponents)=2 AND o.observed_at<o.scheduled_at
      AND s.source_fetched_at<=o.observed_at AND o.observed_at<s.source_fetched_at+$2*interval '1 millisecond'
  ) SELECT DISTINCT ON (p.provider_match_id) p.provider_match_id::text AS "meetingId",
      first.schedule_observation_id::text AS "pageId",p.a::text AS team1,p.b::text AS team2
    FROM observations p JOIN observations first ON first.provider_match_id=p.provider_match_id
      AND first.a=p.a AND first.b=p.b AND first.observed_at<=p.observed_at
    WHERE p.schedule_observation_id=$1 AND p.a<>p.b
      AND $3::timestamptz<p.scheduled_at
    ORDER BY p.provider_match_id,first.observed_at,first.schedule_observation_id`,
    [page.id,SCHEDULE_MAX_AGE_MS,page.checked]);
  return {pageId:page.id,pairs:rows};
}

function verifyInput(input, {meetingId,pageId,team1,team2}) {
  assert.equal(input.page.id,pageId);
  assert.equal(input.meeting.providerMatchId,meetingId);
  assert.deepEqual(input.meeting.opponents.map(t=>t.providerTeamId).sort(),[team1,team2].sort());
  assert.equal(input.forecastIssued,false);
}

export async function saveFirstPairs(pairs, directory, prepare, mode='automatic') {
  await mkdir(directory,{recursive:true});
  const summary = {saved:0,existing:0,failed:[]};
  for (const pair of pairs) {
    const {meetingId,pageId,team1,team2} = pair;
    assert([meetingId,pageId,team1,team2].every(validId) && BigInt(team1)<BigInt(team2));
    const target = join(directory,[meetingId,team1,team2].join('-')+'.json');
    try {
      try {
        const saved=JSON.parse(await readFile(target,'utf8'));
        assert.equal(saved.format,'dl30-first-pair-input-v1');
        assert.equal(saved.mode,mode);
        verifyInput(saved.input,pair);
        summary.existing++;
        continue;
      }
      catch (error) { if (error.code!=='ENOENT') throw error; }
      const input = await prepare(pair);
      verifyInput(input,pair);
      if (input.reserveStatus==='registry_read_failed') throw Error('registry_read_failed');
      const preparedAt = new Date().toISOString();
      const bytes = JSON.stringify({format:'dl30-first-pair-input-v1',mode,preparedAt,
        preparedBeforeScheduledStart:Date.parse(preparedAt)<Date.parse(input.meeting.scheduledAt),input},null,2)+'\n';
      const temp = target+'.'+randomUUID()+'.tmp';
      try {
        await writeFile(temp,bytes,{flag:'wx',flush:true,mode:0o600});
        await link(temp,target);
        summary.saved++;
      } finally { await unlink(temp).catch(error=>{if(error.code!=='ENOENT')throw error;}); }
    } catch (error) {
      if (error.code==='EEXIST') summary.existing++;
      else summary.failed.push(meetingId);
    }
  }
  return summary;
}

export async function collect(db, replayPage=null) {
  const {rows:[lock]} = await db.query(`SELECT pg_try_advisory_xact_lock(
    hashtextextended('dl30-first-pairs:' || coalesce($1::text,'live'),0)) AS acquired`,[replayPage]);
  if (!lock.acquired) return {status:'already_running'};
  const {pageId,pairs,reason} = await findFirstPairs(db,replayPage);
  if (!pairs.length) return {status:reason??'no_eligible_pairs',pageId};
  let history;
  const loadHistory = ()=>history??=loadPreparationHistory();
  return {pageId,...await saveFirstPairs(pairs,replayPage?join(journal,'replay',replayPage):journal,
    async pair=>attachHistory(await readScheduleInputs(db,pair.pageId,pair.meetingId),loadHistory),
    replayPage?'archived_page_replay':'automatic')};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const args=process.argv.slice(2);
  assert(!args.length || (args.length===2 && args[0]==='--replay-page' && validId(args[1])),
    'Usage: collect-dl30-first-pairs.mjs [--replay-page PAGE]');
  const url=process.env.DATABASE_URL;
  assert(['localhost','127.0.0.1'].includes(new URL(url).hostname),'local database required');
  let scheduleStatus;
  if (!args.length) {
    const db=createDatabase(url);
    try {
      const page=await new UpcomingService(db,process.env.PANDASCORE_API_TOKEN).schedule(true);
      scheduleStatus=page.status;
    } finally { await db.destroy(); }
  }
  const check=await readSnapshot(url,async db=>{
    const result=await collect(db,args[1]??null);
    const summary={...result,scheduleStatus,checkedAt:new Date().toISOString()};
    if (!args.length && result.status!=='already_running') {
      await mkdir(journal,{recursive:true});
      const path=join(journal,'last-check.json'),temp=path+'.'+randomUUID()+'.tmp';
      try {
        await writeFile(temp,JSON.stringify(summary)+'\n',{flag:'wx',flush:true,mode:0o600});
        await rename(temp,path);
      } finally { await unlink(temp).catch(error=>{if(error.code!=='ENOENT')throw error;}); }
    }
    return summary;
  });
  console.log(JSON.stringify(check));
  if (check.failed?.length || (scheduleStatus && scheduleStatus!=='ready')) process.exitCode=1;
}
