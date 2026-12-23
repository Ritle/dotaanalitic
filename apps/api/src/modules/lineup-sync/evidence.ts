import {createHash} from 'node:crypto';
import {AccountEvidenceSchema} from '@dota/contracts';
import {canonicalContextJson, sql, type Db} from '@dota/db';

type Channel='roster'|'catalogue';
const reviewedSource=(source:string,id:string)=>
  source==='reviewed-current-accounts-v1:https://api.opendota.com/api/proPlayers'||
  source==='reviewed-current-catalogue-v1:https://api.opendota.com/api/proPlayers'||
  source==='reviewed-current-profile-v1:https://api.opendota.com/api/players/'+id||
  /^reviewed-single-account-v1:https:\/\/web\.archive\.org\/web\/\d{14}id_\/https:\/\/api\.opendota\.com\/api\/proPlayers\??$/.test(source);

// Keep the full history for roster accounts. Outside rosters only reviewed,
// primary numeric accounts can travel. A rejected mapping must never be
// silently filtered out of the history of a previously exported account.
async function collectEvidence(db:Db,channel:Channel) {
  const {rows}=await sql<{
    player_id:string; primary_account:string|null; provider:string; external_account_id:string;
    link_status:string; event_at:Date|null; known_at:Date|null; fetched_at:Date;
    evidence_ref:string|null; source:string;
    eligible:boolean; evidence_sha256:string;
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
    e.link_status,e.event_at,e.known_at,e.fetched_at,e.evidence_ref,e.source,e.evidence_sha256,
    ${channel==='roster'?sql`true`:sql`e.fetched_at<=now() AND EXISTS (
      SELECT 1 FROM account_evidence_local_receipts r WHERE r.evidence_id=e.id
        AND r.database_key=account_evidence_database_key() AND r.observed_at<=now()
    ) AND NOT EXISTS (SELECT 1 FROM player_external_accounts l
      WHERE l.external_account_id=e.external_account_id OR l.player_id=e.player_id)`} AS eligible
  FROM player_account_evidence e JOIN players p ON p.id=e.player_id
  ${channel==='roster'?sql`JOIN accounts USING(external_account_id)`:sql`
    WHERE (SELECT count(*) FROM owner)=1
      AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.external_account_id=e.external_account_id)`}
  ORDER BY e.external_account_id,e.id`.execute(db);
  const blocked=new Set<string>(),verified=new Set<string>();
  const deliveries=rows.map(r=>{
    const proof=AccountEvidenceSchema.parse({playerId:r.player_id,provider:r.provider,externalAccountId:r.external_account_id,
      status:r.link_status,eventAt:r.event_at?.toISOString()??null,knownAt:r.known_at?.toISOString()??null,
      fetchedAt:r.fetched_at.toISOString(),evidenceRef:r.evidence_ref,source:r.source});
    const body=canonicalContextJson(proof);
    const account=r.external_account_id,digest=createHash('sha256').update(body).digest('hex');
    if(channel==='catalogue'){
      const ref=proof.evidenceRef;
      if(!r.eligible||r.primary_account!==account||r.evidence_sha256!==digest||!ref||
        proof.provider!=='opendota'||proof.status==='provisional'||
        (proof.status==='verified'&&(!reviewedSource(proof.source,account)||
          !/^review-sha256:[a-f0-9]{64};payload-sha256:[a-f0-9]{64};account:\d+$/.test(ref)||
          !ref.endsWith(';account:'+account))))blocked.add(account);
      if(proof.status==='verified')verified.add(account);
    }
    return {body,account,primary:r.primary_account,digest};
  });
  return channel==='roster'?deliveries:deliveries.filter(r=>verified.has(r.account)&&!blocked.has(r.account));
}

export const collectRosterEvidence=(db:Db)=>collectEvidence(db,'roster');
export const collectCatalogueEvidence=(db:Db)=>collectEvidence(db,'catalogue');

type DeliveryRow=Awaited<ReturnType<typeof collectRosterEvidence>>[number];

async function deliverBatch(remote:Db,pending:DeliveryRow[],channel:Channel):Promise<number> {
  try {
    await remote.transaction().execute(async tx=>{
      for(let i=0;i<pending.length;i+=256){
        const receiver=channel==='roster'?sql`operations_sync.receive_roster_evidence`:sql`operations_sync.receive_catalogue_evidence`;
        await sql`SELECT ${receiver}(${JSON.stringify(pending.slice(i,i+256))}::jsonb)`.execute(tx);
      }
    });
  } catch(error) {
    if(!(error instanceof Error && 'code' in error && error.code==='P1001'))throw error;
    // A new player may still be on the way via the operational copier. Keep all
    // proofs for their account together and allow other accounts to make progress.
    const accounts=[...new Set(pending.map(r=>r.account))];
    if(accounts.length===1)return 0;
    const left=new Set(accounts.slice(0,Math.ceil(accounts.length/2)));
    return await deliverBatch(remote,pending.filter(r=>left.has(r.account)),channel)+
      await deliverBatch(remote,pending.filter(r=>!left.has(r.account)),channel);
  }
  for(let i=0;i<pending.length;i+=256){
    await sql`SELECT operations_sync.observe_roster_evidence(${pending.slice(i,i+256).map(r=>r.digest)}::text[])`.execute(remote);
  }
  return pending.length;
}

async function syncEvidence(remote:Db,rows:DeliveryRow[],channel:Channel) {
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
    const sent=await deliverBatch(remote,pending,channel);
    delivered+=sent;
    deferred+=pending.length-sent;
  }
  return {checked:rows.length,delivered,deferred};
}

export async function syncRosterEvidence(local:Db,remote:Db) {
  const {checked,delivered,deferred}=await syncEvidence(remote,await collectRosterEvidence(local),'roster');
  if(deferred)throw Error('roster_numeric_mapping_pending');
  return {checked,delivered};
}

export async function syncCatalogueEvidence(local:Db,remote:Db) {
  // An older VPS still accepts ordinary roster evidence. Never send new data to it.
  const {rows}=await sql<{enabled:boolean}>`SELECT coalesce(has_function_privilege(
    to_regprocedure('operations_sync.receive_catalogue_evidence(jsonb)'),'EXECUTE'),false) AS enabled`.execute(remote);
  if(!rows[0]?.enabled)return {state:'receiver_unavailable' as const};
  const counts=await syncEvidence(remote,await collectCatalogueEvidence(local),'catalogue');
  return {state:counts.deferred?'pending':'synced',...counts};
}
