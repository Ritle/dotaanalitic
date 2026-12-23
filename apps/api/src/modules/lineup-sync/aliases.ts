import {createHash} from 'node:crypto';
import {AliasEvidenceSchema,Steam32Schema} from '@dota/contracts';
import {canonicalContextJson,sql,type Db} from '@dota/db';

// Names are suggestions. This channel cannot write player identities or provider links.
export async function collectPlayerAliases(local:Db){
  const {rows}=await sql<{
    player:string;account:string;alias:string;source:string;ref:string;observed:Date;
    known:Date;event:Date|null;digest:string;
  }>`SELECT a.player_id::text AS player,p.opendota_account_id::text AS account,a.alias,a.source,
      a.evidence_ref AS ref,a.observed_at AS observed,a.known_at AS known,a.event_at AS event,
      a.evidence_sha256 AS digest
    FROM player_alias_history a JOIN players p ON p.id=a.player_id
    WHERE (SELECT count(*) FROM app_users WHERE is_active AND account_role='owner')=1
      AND a.evidence_sha256 IS NOT NULL AND a.evidence_ref IS NOT NULL
      AND a.observed_at<=now() AND a.known_at<=now() AND a.valid_from IS NULL AND a.valid_to IS NULL
      AND EXISTS(SELECT 1 FROM player_account_evidence e JOIN account_evidence_local_receipts r
        ON r.evidence_id=e.id AND r.database_key=account_evidence_database_key() AND r.observed_at<=now()
        WHERE e.player_id=p.id AND e.external_account_id=p.opendota_account_id::text
          AND e.link_status='verified' AND e.fetched_at<=now())
      AND NOT EXISTS(SELECT 1 FROM player_account_evidence e
        WHERE e.external_account_id=p.opendota_account_id::text AND (e.player_id<>p.id OR e.link_status='rejected'))
      AND NOT EXISTS(SELECT 1 FROM player_external_accounts l WHERE l.external_account_id=p.opendota_account_id::text)
    ORDER BY a.id`.execute(local);
  return rows.flatMap(r=>{
    const account=Steam32Schema.parse(r.account);
    const proof=AliasEvidenceSchema.parse({playerId:r.player,alias:r.alias,source:r.source,
      evidenceRef:r.ref,fetchedAt:r.observed.toISOString(),knownAt:r.known.toISOString(),
      eventAt:r.event?.toISOString()??null});
    const body=canonicalContextJson(proof);
    if(createHash('sha256').update(body).digest('hex')!==r.digest)throw Error('alias_digest_mismatch');
    const owner=r.source==='owner-reviewed-pandascore-player'&&/^catalogue-binding:[1-9]\d*:pandascore:[1-9]\d*$/.test(r.ref);
    const reviewed=(r.source==='reviewed-current-accounts-v1:https://api.opendota.com/api/proPlayers'||
      r.source==='reviewed-current-catalogue-v1:https://api.opendota.com/api/proPlayers'||
      r.source==='reviewed-current-profile-v1:https://api.opendota.com/api/players/'+account||
      r.source==='reviewed-current-profile-v1:stratz:player:'+account||
      /^reviewed-single-account-v1:https:\/\/web\.archive\.org\/web\/\d{14}id_\/https:\/\/api\.opendota\.com\/api\/proPlayers\??$/.test(r.source))
      &&/^review-sha256:[a-f0-9]{64};payload-sha256:[a-f0-9]{64};account:\d+$/.test(r.ref);
    const replay=/^https:\/\/(bo3\.gg|cyberscore\.live|game-tournaments\.com|ggscore\.com)\/[^?#\s]+$/.test(r.source)
      &&/^report-sha256:[a-f0-9]{64};replay-sha256:[a-f0-9]{64};match:\d+;account:\d+$/.test(r.ref);
    return owner||((reviewed||replay)&&r.ref.endsWith(';account:'+account))?[{body,digest:r.digest,account}]:[];
  });
}

export async function syncPlayerAliases(local:Db,remote:Db){
  const enabled=await sql<{ok:boolean}>`SELECT coalesce(has_function_privilege(
    to_regprocedure('operations_sync.receive_player_aliases(jsonb)'),'EXECUTE'),false) AS ok`.execute(remote);
  if(!enabled.rows[0]?.ok)return {state:'receiver_unavailable' as const};
  const rows=await collectPlayerAliases(local);
  let delivered=0,deferred=0;
  for(let i=0;i<rows.length;i+=128){
    const batch=rows.slice(i,i+128);
    const missing=async()=>new Set((await sql<{digest:string}>`SELECT digest FROM
      operations_sync.missing_player_aliases(${batch.map(r=>r.digest)}::text[]) digest`.execute(remote)).rows.map(r=>r.digest));
    const needed=await missing();
    if(!needed.size)continue;
    const pending=batch.filter(r=>needed.has(r.digest));
    await sql`SELECT operations_sync.receive_player_aliases(${JSON.stringify(pending)}::jsonb)`.execute(remote);
    const after=await missing();
    deferred+=after.size;
    delivered+=pending.length-after.size;
  }
  return {state:deferred?'pending':'synced',checked:rows.length,delivered,deferred};
}
