import {createDatabase} from '../../../packages/db/dist/index.js';
import {loadMonitorHistory} from '../bo3-monitor-input.mjs';
import {collect} from './collect.mjs';

// Keep operator-only roster evidence inside bo3_watch.cycles.
export function cycleLog({status,page,slots}) {
  const event={event:'bo3_capture',status,page};
  if(!slots)return event;
  return {...event,meetings:slots.length,saved:slots.filter(s=>s.status==='saved').length};
}

export async function run(release) {
  const local='postgresql://dota-bo3-watch@localhost/dota_operations_stage?host=/var/run/postgresql';
  const db=createDatabase(local);
  try {
    const frame=await loadMonitorHistory({BO3_MONITOR_HISTORY_FILE:'/var/lib/dota-bo3-watch/history.gz'});
    console.log(JSON.stringify(cycleLog(await collect(db,frame,release))));
  } catch(e) {
    const safe=['stale_schedule','bad_schedule','page_superseded','duplicate_fixture','schedule_reversed',
      'invalid compressed history','invalid history bytes'];
    console.error(JSON.stringify({event:'bo3_capture_failed',code:safe.includes(e.message)?e.message:
      /^[A-Z0-9_]{3,30}$/.test(e.code??'')?e.code:'invalid_input'}));
    process.exitCode=1;
  } finally {await db.destroy();}
}
