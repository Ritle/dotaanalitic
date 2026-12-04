import assert from 'node:assert/strict';
import {appendFile,readFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import pg from 'pg';

// PC1 already owns both connections. Never log DSNs or provider credentials.
const local=new pg.Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:5000});
const remote=new pg.Client({connectionString:process.env.OPERATIONS_SYNC_URL,connectionTimeoutMillis:5000});
const fence='pc1_pandascore_quota_moved';
try {
  const [mode,...extra]=process.argv.slice(2);
  assert(['check','switch'].includes(mode)&&!extra.length);
  for(const name of ['DATABASE_URL','OPERATIONS_SYNC_URL']){
    assert(['localhost','127.0.0.1'].includes(new URL(process.env[name]).hostname));
  }
  await local.connect();
  await remote.connect();
  assert.equal((await local.query('SELECT current_database() AS name')).rows[0].name,'dota_analytics');
  const target=(await remote.query(`SELECT current_database() AS name,current_user AS role,
    has_table_privilege('schedule_feed.pages','SELECT') AND has_column_privilege('public.pandascore_request_quota','requests_used','UPDATE') AS ready`)).rows[0];
  assert(target.name==='dota_operations_stage' && target.role==='dota_operations_sync' && target.ready);
  const envText=await readFile('.env','utf8');
  const configured=/^\s*(?:export\s+)?PANDASCORE_SHARED_DATABASE_URL\s*=/m.test(envText);
  const url=process.env.OPERATIONS_SYNC_URL;
  assert(!configured || process.env.PANDASCORE_SHARED_DATABASE_URL===url);
  assert(!/[\r\n"\\]/.test(url));
  if(mode==='switch'){
    await local.query('BEGIN');
    await local.query(`LOCK TABLE public.pandascore_request_quota IN SHARE ROW EXCLUSIVE MODE`);
    const fenced=await local.query('SELECT 1 FROM pg_trigger WHERE tgrelid=\'public.pandascore_request_quota\'::regclass AND tgname=$1',[fence]);
    if(!fenced.rowCount){
      const active=await remote.query(`SELECT EXISTS(SELECT FROM schedule_feed.pages) OR
        EXISTS(SELECT FROM public.pandascore_request_quota WHERE hour_start>=date_trunc('hour',clock_timestamp(),'UTC') AND requests_used>0) AS active`);
      assert(!active.rows[0].active,'target collector or budget already in use');
      await local.query(`CREATE FUNCTION public.pc1_pandascore_quota_moved() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'pandascore_quota_moved_to_vps'; END $$`);
      await local.query(`CREATE TRIGGER pc1_pandascore_quota_moved BEFORE INSERT ON public.pandascore_request_quota
        FOR EACH ROW EXECUTE FUNCTION public.pc1_pandascore_quota_moved()`);
    }
    await local.query('COMMIT');
    // Let the last bounded provider request record Retry-After on the old connection.
    await wait(45000);
    const {rows:[q]}=await local.query(`SELECT hour_start::text,requests_used,next_request_at::text,blocked_until::text
      FROM public.pandascore_request_quota WHERE singleton`);
    if(q){
      await remote.query('BEGIN');
      await remote.query('INSERT INTO public.pandascore_request_quota(singleton) VALUES(true) ON CONFLICT DO NOTHING');
      await remote.query(`UPDATE public.pandascore_request_quota SET requests_used=CASE
        WHEN hour_start=$1::timestamptz THEN greatest(requests_used,$2) WHEN hour_start<$1::timestamptz THEN $2 ELSE requests_used END,
        hour_start=greatest(hour_start,$1::timestamptz),next_request_at=greatest(next_request_at,$3::timestamptz),
        blocked_until=greatest(blocked_until,$4::timestamptz) WHERE singleton`,
        [q.hour_start,q.requests_used,q.next_request_at,q.blocked_until]);
      await remote.query('COMMIT');
    }
    if(!configured)await appendFile('.env','\nPANDASCORE_SHARED_DATABASE_URL="'+url+'"\n');
  }
  console.log(JSON.stringify({status:mode==='switch'?'switched':'ready',database:target.name}));
} catch(e){console.error('schedule_handoff_failed',/^[A-Z0-9_]{2,30}$/.test(e.code??'')?e.code:'check_configuration');process.exitCode=1;}
finally{await Promise.allSettled([local.end(),remote.end()]);}
