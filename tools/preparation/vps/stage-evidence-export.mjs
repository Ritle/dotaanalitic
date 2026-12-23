import {createHash} from 'node:crypto';
import {sql,canonicalContextJson,readAccountEvidence,resolveIdentity} from '../../../packages/db/dist/index.js';
import {AccountEvidenceSchema,Steam32Schema} from '../../../packages/contracts/dist/index.js';

const sha=value=>createHash('sha256').update(value).digest('hex');
const source='reviewed-current-accounts-v1:https://api.opendota.com/api/proPlayers';

// Only primary numeric identities already reviewed on this workstation.
// The bundle is private, not an instruction to create a global provider link.
export async function collectStageEvidence(db,accounts){
 if(!Array.isArray(accounts)||accounts.length<1||accounts.length>2||new Set(accounts).size!==accounts.length)
  throw Error('invalid_scope');
 const ids=accounts.map(id=>Steam32Schema.parse(id));
 return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  const rows=await readAccountEvidence(tx,ids);
  const out=[];
  for(const id of ids){
   const resolved=resolveIdentity(rows,id,null);
   const facts=rows.filter(p=>p.externalAccountId===id);
   if(resolved.status!=='verified'||facts.length!==1)throw Error('ambiguous_evidence');
   const {observationId,...values}=facts[0];
   const p=AccountEvidenceSchema.parse(values);
   if(p.status!=='verified'||p.provider!=='opendota'||p.source!==source||p.playerId!==resolved.playerId||
      !/^review-sha256:[a-f0-9]{64};payload-sha256:[a-f0-9]{64};account:[1-9]\d*$/.test(p.evidenceRef??'')||
      !p.evidenceRef.endsWith(';account:'+id))throw Error('unsupported_evidence');
   const body=canonicalContextJson(p),digest=sha(body);
   const valid=await sql`SELECT 1 FROM player_account_evidence e JOIN players p ON p.id=e.player_id
    JOIN account_evidence_local_receipts r ON r.evidence_id=e.id AND r.database_key=account_evidence_database_key()
    WHERE e.player_id=${p.playerId} AND p.opendota_account_id=${id}
     AND e.evidence_sha256=${digest} AND 'proof:'||e.id::text=${observationId}
     AND r.observed_at<=now() AND e.fetched_at<=now() AND (e.known_at IS NULL OR e.known_at<=now())
     AND (e.event_at IS NULL OR e.event_at<=now())`.execute(tx);
   if(valid.rows.length!==1)throw Error('primary_receipt_required');
   out.push({body,digest,primary:id});
  }
  if(new Set(out.map(e=>JSON.parse(e.body).playerId)).size!==ids.length)throw Error('duplicate_player');
  return out;
 });
}
