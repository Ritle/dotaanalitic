import {createHash} from 'node:crypto';
import {AccountEvidenceSchema} from '@dota/contracts';
import {canonicalContextJson, sql, type Db} from '@dota/db';

// Include pending registrations and independently saved role templates. Re-scan on
// startup so a successful local commit survives an interrupted remote delivery.
export async function collectRosterEvidence(db:Db) {
  const {rows}=await sql<{
    player_id:string; primary_account:string|null; provider:string; external_account_id:string;
    link_status:string; event_at:Date|null; known_at:Date|null; fetched_at:Date;
    evidence_ref:string|null; source:string;
  }>`WITH owner AS (
    SELECT id FROM app_users WHERE is_active AND account_role='owner'
  ), selected AS (
    SELECT l.player_id FROM provider_player_links l JOIN owner ON owner.id=l.owner_user_id
    UNION SELECT (slot->>'playerId')::bigint FROM owner_lineup_templates t JOIN owner ON owner.id=t.owner_user_id,
      LATERAL jsonb_array_elements(t.lineup) slot
    UNION SELECT (slot->>'playerId')::bigint FROM expected_roster_catalogue_bindings b JOIN owner ON owner.id=b.owner_user_id,
      LATERAL jsonb_array_elements(b.binding->'players') slot
  ), accounts AS (
    SELECT DISTINCT external_account_id FROM player_account_evidence JOIN selected USING(player_id)
  )
  SELECT e.player_id::text,p.opendota_account_id::text AS primary_account,e.provider,e.external_account_id,
    e.link_status,e.event_at,e.known_at,e.fetched_at,e.evidence_ref,e.source
  FROM player_account_evidence e JOIN accounts USING(external_account_id) JOIN players p ON p.id=e.player_id
  ORDER BY e.external_account_id,e.id`.execute(db);
  return rows.map(r=>{
    const proof=AccountEvidenceSchema.parse({playerId:r.player_id,provider:r.provider,externalAccountId:r.external_account_id,
      status:r.link_status,eventAt:r.event_at?.toISOString()??null,knownAt:r.known_at?.toISOString()??null,
      fetchedAt:r.fetched_at.toISOString(),evidenceRef:r.evidence_ref,source:r.source});
    const body=canonicalContextJson(proof);
    return {body,account:r.external_account_id,primary:r.primary_account,digest:createHash('sha256').update(body).digest('hex')};
  });
}

type DeliveryRow=Awaited<ReturnType<typeof collectRosterEvidence>>[number];

async function deliverBatch(remote:Db,pending:DeliveryRow[]):Promise<number> {
  try {
    await remote.transaction().execute(async tx=>{
      for(let i=0;i<pending.length;i+=256){
        await sql`SELECT operations_sync.receive_roster_evidence(${JSON.stringify(pending.slice(i,i+256))}::jsonb)`.execute(tx);
      }
    });
  } catch(error) {
    if(!(error instanceof Error && 'code' in error && error.code==='P1001'))throw error;
    // A new player may still be on the way via the operational copier. Keep all
    // proofs for their account together and allow other accounts to make progress.
    const accounts=[...new Set(pending.map(r=>r.account))];
    if(accounts.length===1)return 0;
    const left=new Set(accounts.slice(0,Math.ceil(accounts.length/2)));
    return await deliverBatch(remote,pending.filter(r=>left.has(r.account)))+
      await deliverBatch(remote,pending.filter(r=>!left.has(r.account)));
  }
  for(let i=0;i<pending.length;i+=256){
    await sql`SELECT operations_sync.observe_roster_evidence(${pending.slice(i,i+256).map(r=>r.digest)}::text[])`.execute(remote);
  }
  return pending.length;
}

export async function syncRosterEvidence(local:Db,remote:Db) {
  const rows=await collectRosterEvidence(local);
  let delivered=0,deferred=0;
  for(let offset=0;offset<rows.length;){
    let end=Math.min(rows.length,offset+256);
    // Do not split contradictory observations about the same account across batches.
    if(end<rows.length)while(end>offset && rows[end-1]?.account===rows[end]?.account)end--;
    if(end===offset){
      end=offset+1;
      while(end<rows.length && rows[end]?.account===rows[offset]?.account)end++;
    }
    const batch=rows.slice(offset,end);
    offset=end;
    const digests=batch.map(r=>r.digest);
    const {rows:missing}=await sql<{digest:string}>`SELECT digest FROM operations_sync.missing_roster_evidence(${digests}::text[]) digest`.execute(remote);
    const needed=new Set(missing.map(r=>r.digest));
    if(!needed.size)continue;
    const pending=batch.filter(r=>needed.has(r.digest));
    const sent=await deliverBatch(remote,pending);
    delivered+=sent;
    deferred+=pending.length-sent;
  }
  if(deferred)throw Error('roster_numeric_mapping_pending');
  return {checked:rows.length,delivered};
}
