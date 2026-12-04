import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createDatabase,sql,withScheduleAuthority} from '../../packages/db/dist/index.js';
import {UpcomingService} from '../../apps/api/dist/modules/upcoming/service.js';

const db=createDatabase(process.env.DATABASE_URL);
try {
  const url=process.env.PANDASCORE_SHARED_DATABASE_URL;
  assert(url,'missing schedule authority');
  let requests=0;
  const client=new UpcomingService(db,undefined,async()=>{requests++;throw Error('operator_provider_request');});
  const response=await client.schedule(true);
  assert(response.status==='ready'&&response.snapshot&&requests===0,'operator_schedule_unavailable');
  const {snapshot}=response;
  const digest=createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  const result=await withScheduleAuthority(url,async remote=>{
    const {rows:[page]}=await sql`SELECT id::text,recorded_at FROM schedule_feed.pages
      WHERE snapshot_sha256=${digest} AND fetched_at=${snapshot.source.fetchedAt}`.execute(remote);
    assert(page,'operator_page_missing_from_server');
    const {rows:pairs}=await sql`SELECT meeting_id,first_team_id,second_team_id FROM schedule_feed.pair_observations
      WHERE page_id=${page.id}::bigint AND tournament_id='22545' AND edition_id='11243' AND best_of=3 ORDER BY meeting_id`.execute(remote);
    return {pageId:page.id,recordedAt:page.recorded_at,fetchedAt:snapshot.source.fetchedAt,digest,
      meetings:snapshot.data.length,dreamLeaguePairs:pairs,operatorProviderRequests:requests};
  });
  console.log(JSON.stringify(result));
} catch(e){console.error('shared_schedule_verification_failed',e.code==='ERR_ASSERTION'?e.message:'database_or_source_unavailable');process.exitCode=1;}
finally{await db.destroy();}
