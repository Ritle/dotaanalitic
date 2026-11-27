import {isDeepStrictEqual} from 'node:util';
import {sql,type Db} from '@dota/db';
import {Bo3DecisionHistorySchema,SeriesJournalResultSchema,type SeriesJournalResult} from '../../../../../packages/contracts/dist/series/journal.js';
import {SeriesJournalRepository} from '../../../../../packages/db/dist/journal/series.js';
import {seriesResultsInSnapshot} from './series-journal-result.js';

function evidence(result:SeriesJournalResult) {
  if(result.state==='invalid_receipt') return result;
  // A new transport timestamp or receipt ID alone does not change the source
  // bytes. Keep the original receipt on the immutable version.
  const {receiptId:_,fetchedAt:__,...facts}=result;
  return facts;
}

export async function recordBo3Decision(db:Db,owner:string,fixture:string) {
  // Reconcile and append from one snapshot. On a competing insert PostgreSQL
  // raises 40001; retry the whole read, including corrected map evidence.
  for(let attempt=1;;attempt++) {
    try {
      return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
        const entry=await new SeriesJournalRepository(tx).latest(owner,fixture);
        if(!entry) throw new Error('bo3_journal_entry_missing');
        const current=(await seriesResultsInSnapshot(tx,owner,[entry.snapshot])).get(fixture);
        if(!current) throw new Error('bo3_result_receipt_missing');
        const {rows:[prior]}=await sql<{revision:number;result:unknown}>`SELECT revision,result
          FROM bo3_result_decisions WHERE owner_user_id=${owner}::uuid AND provider_match_id=${fixture}::bigint
          ORDER BY revision DESC LIMIT 1`.execute(tx);
        if(prior && isDeepStrictEqual(evidence(current),evidence(SeriesJournalResultSchema.parse(prior.result))))
          return current;
        await sql`INSERT INTO bo3_result_decisions(owner_user_id,provider_match_id,revision,attempt_revision,result)
          VALUES(${owner}::uuid,${fixture}::bigint,${(prior?.revision??0)+1},${entry.revision},${JSON.stringify(current)}::jsonb)
          ON CONFLICT (owner_user_id,provider_match_id,revision) DO NOTHING`.execute(tx);
        return current;
      });
    } catch(error) {
      if(!(error instanceof Error && 'code' in error && error.code==='40001') || attempt>=6) throw error;
    }
  }
}

export async function readBo3DecisionHistory(db:Db,owner:string,fixture:string,before?:number) {
  const {rows}=await sql<{revision:number;attemptRevision:number;checked_at:Date;result:unknown}>`
    SELECT revision,attempt_revision AS "attemptRevision",checked_at,result FROM bo3_result_decisions
    WHERE owner_user_id=${owner}::uuid AND provider_match_id=${fixture}::bigint
    ${before===undefined?sql``:sql`AND revision<${before}`} ORDER BY revision DESC LIMIT 51`.execute(db);
  const items=rows.slice(0,50).map(({revision,attemptRevision,checked_at,result})=>({
    revision,attemptRevision,checkedAt:checked_at.toISOString(),result
  }));
  return Bo3DecisionHistorySchema.parse({items,nextBeforeRevision:rows.length>50?items[49]!.revision:null});
}
