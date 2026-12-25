import {sql} from '../../../packages/db/dist/index.js';
import {withOperations} from '../../../apps/api/dist/modules/lineup-sync/transport.js';
import {pageLimit} from './discovery.mjs';

// Counts describe the last completed pass, never a forecast or live roster guarantee.
try{
  const report=await withOperations(process.env.RESEARCH_DATABASE_URL,process.env.LINEUP_SYNC_SSH_DIR,db=>
    db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const [discovery]=(await sql`SELECT page,next_at,last_page,last_size,last_at,failure,capped FROM preparation_authority.discovery`.execute(tx)).rows;
      const pins=(await sql`SELECT stage,revision,until_at,coalesce(until_at>now(),false) AS active
        FROM preparation_authority.latest_pins ORDER BY stage`.execute(tx)).rows;
      const stages=(await sql`SELECT stage,schedule_id,attempted_at,next_at,failure,extra_id,pin_revision,scheduled_until>now() AS scheduled
        FROM preparation_authority.stage_scope
        WHERE watch_until>now() ORDER BY stage`.execute(tx)).rows;
      const rows=(await sql`WITH current_receipts AS (
        SELECT stage,max(receipt_id) AS receipt_id FROM preparation_authority.worker_results GROUP BY stage
      ) SELECT w.stage,w.status,w.reasons,w.checked_at,
        CASE WHEN a.revision IS NOT NULL THEN a.revision IS DISTINCT FROM w.account_five_revision
          ELSE w.account_five_revision IS NOT NULL OR g.revision IS DISTINCT FROM w.general_revision END AS changed,
        d.stage IS NOT NULL AS requested,h.checked_at AS history_at,
        h.checked_at>now()-interval '15 minutes' AS fresh,h.exact_maps,h.usable_maps,h.stable
      FROM preparation_authority.worker_results w JOIN current_receipts USING(stage,receipt_id)
      LEFT JOIN preparation_authority.history_status h ON h.stage=w.stage AND h.provider_team_id=w.provider_team_id
      LEFT JOIN preparation_authority.current_history_demands d ON d.stage=w.stage AND d.provider_team_id=w.provider_team_id
      LEFT JOIN LATERAL (SELECT revision FROM preparation_authority.account_five_selections
        WHERE tournament_id=w.stage AND provider_team_id=w.provider_team_id ORDER BY revision DESC LIMIT 1) a ON true
      LEFT JOIN preparation_authority.current_general_lineups g ON g.provider_team_id=w.provider_team_id`.execute(tx)).rows;
      return {discovery:{...discovery,pageLimit},pins,stages:stages.map(s=>{
        const latest=rows.filter(r=>r.stage===s.stage);
        const counts={ready:0,review:0,unavailable:0,changed:0};
        const history={requested:0,pending:0,stale:0,noExactFive:0,insufficient:0,conflicting:0,stable:0};
        const reasons=new Map();
        for(const row of latest){
          counts[row.changed?'changed':row.status]++;
          if(!row.changed&&row.requested){
            history.requested++;
            if(!row.history_at)history.pending++;
            else if(!row.fresh)history.stale++;
            else if(!row.exact_maps)history.noExactFive++;
            else if(row.usable_maps<3)history.insufficient++;
            else if(!row.stable)history.conflicting++;
            else history.stable++;
          }
          if(!row.changed)for(const reason of row.reasons)reasons.set(reason,(reasons.get(reason)??0)+1);
        }
        return {stage:s.stage,scheduleId:s.schedule_id,attemptedAt:s.attempted_at,nextAt:s.next_at,
          source:s.scheduled?(s.extra_id?'extra_page':'first_page'):'pin',pinned:!!s.pin_revision,
          awaitingRosters:s.failure==='awaiting_rosters',failure:s.failure==='awaiting_rosters'?null:s.failure,
          checkedAt:latest.length?new Date(Math.max(...latest.map(r=>r.checked_at.getTime()))):null,
          previousPass:!!s.failure&&latest.length>0,teams:latest.length,...counts,history,reasons:Object.fromEntries(reasons)};
      })};
    }));
  console.log(JSON.stringify({format:'preparation-stage-status-v1',...report}));
}catch(error){
  const reason=/^[A-Z0-9_]{5,24}$/.test(error.code??'')?error.code:
    error.message==='registry_tunnel'?'tunnel':'unavailable';
  console.error('Не удалось получить сводку подготовки.',reason);process.exitCode=1;
}
