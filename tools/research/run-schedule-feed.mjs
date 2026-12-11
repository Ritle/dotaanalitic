import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDatabase,sql,collectSharedSchedulePage,PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {PandaScoreClient} from '../../packages/ingestion/dist/pandascore/client.js';
import {DurablePandaScoreBudget} from '../../packages/ingestion/dist/pandascore/budget.js';

let db;
try {
  const [mode,...extra]=process.argv.slice(2);
  if(mode==='h2-readiness'){
    if(extra.length!==1 || !extra[0])throw Error('usage');
    // The local checkout supplies H2 and its evidence files. The deployed feed bundle runs check/collect.
    const {runH2ScheduleCycle}=await import(new URL('./check-h2-future-watch.mjs',import.meta.url));
    const {exitCode,report}=await runH2ScheduleCycle(extra[0]);
    console.log(JSON.stringify(report));
    process.exitCode=exitCode;
  } else {
    if(extra.length||!['check','collect'].includes(mode))throw Error('usage');
    db=createDatabase('postgresql://dota-schedule@localhost/dota_operations_stage?host=%2Fvar%2Frun%2Fpostgresql');
    await runScheduleFeed(mode,db);
  }
} catch {console.error('schedule_feed_failed');process.exitCode=1;}
finally {await db?.destroy();}

async function runScheduleFeed(mode,db) {
  if(mode==='check'){
    const result=await sql`SELECT current_user AS identity,current_database() AS database,
    (SELECT count(*)::int FROM schedule_feed.pages) AS pages,
    has_column_privilege('schedule_feed.pages','snapshot_text','INSERT')
      AND has_column_privilege('schedule_feed.poll','next_attempt_at','UPDATE')
      AND has_table_privilege('public.pandascore_request_quota','UPDATE') AS writable`.execute(db);
    if(!result.rows[0].writable)throw Error('feed_permissions');
    console.log(JSON.stringify(result.rows[0]));
  } else {
    const token=(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'pandascore.token'),'utf8')).trim();
    const budget=new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db,''));
    const client=new PandaScoreClient({apiToken:token,maxRequests:2},{budget});
    const result=await collectSharedSchedulePage(db,()=>client.getUpcomingMatches(),token);
    console.log(JSON.stringify(result));
    if(!['published','busy','cooldown'].includes(result.status))process.exitCode=1;
  }
}
