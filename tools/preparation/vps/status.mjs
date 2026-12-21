import {sql} from '../../../packages/db/dist/index.js';
import {withOperations} from '../../../apps/api/dist/modules/lineup-sync/transport.js';

// Counts describe the last completed pass, never a forecast or live roster guarantee.
try{
  const report=await withOperations(process.env.RESEARCH_DATABASE_URL,process.env.LINEUP_SYNC_SSH_DIR,db=>
    db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const stages=(await sql`SELECT stage,schedule_id,attempted_at,next_at,failure FROM preparation_authority.worker_stages
        WHERE watch_until>now() ORDER BY stage`.execute(tx)).rows;
      const rows=(await sql`WITH current_receipts AS (
        SELECT stage,max(receipt_id) AS receipt_id FROM preparation_authority.worker_results GROUP BY stage
      ) SELECT w.stage,w.status,w.reasons,w.checked_at,g.revision IS DISTINCT FROM w.general_revision AS changed
      FROM preparation_authority.worker_results w JOIN current_receipts USING(stage,receipt_id)
      LEFT JOIN preparation_authority.current_general_lineups g ON g.provider_team_id=w.provider_team_id`.execute(tx)).rows;
      return stages.map(s=>{
        const latest=rows.filter(r=>r.stage===s.stage);
        const counts={ready:0,review:0,unavailable:0,changed:0};
        const reasons=new Map();
        for(const row of latest){
          counts[row.changed?'changed':row.status]++;
          if(!row.changed)for(const reason of row.reasons)reasons.set(reason,(reasons.get(reason)??0)+1);
        }
        return {stage:s.stage,scheduleId:s.schedule_id,attemptedAt:s.attempted_at,nextAt:s.next_at,
          failure:s.failure,checkedAt:latest.length?new Date(Math.max(...latest.map(r=>r.checked_at.getTime()))):null,
          previousPass:!!s.failure&&latest.length>0,teams:latest.length,...counts,reasons:Object.fromEntries(reasons)};
      });
    }));
  console.log(JSON.stringify({format:'preparation-stage-status-v1',stages:report}));
}catch{
  console.error('Preparation status unavailable');process.exitCode=1;
}
