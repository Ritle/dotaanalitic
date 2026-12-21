import {createHash} from 'node:crypto';
import {sql,canonicalContextJson,estimateLaneRoles,stableFivePositions} from '../../../packages/db/dist/index.js';
import {PreparationSelectionSchema,RoleLanePayloadSchema,Steam32Schema} from '../../../packages/contracts/dist/index.js';

const policy='archive-exact-five-roles-v1';
const key=ids=>JSON.stringify([...ids].sort());
const windowMs=30*86400000;

async function readArchive(archive,accounts){
  return archive.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    await sql`SET LOCAL statement_timeout='12s'`.execute(tx);
    const [control]=(await sql`SELECT date_trunc('milliseconds',transaction_timestamp()) AS cutoff
      FROM public.descriptive_archive_control WHERE singleton AND revision=1 AND purpose='descriptive-only'`.execute(tx)).rows;
    if(!control)throw Error('wrong_archive');
    const cutoff=control.cutoff;
    const maps=(await sql`WITH selected AS (
      SELECT m.id,m.started_at,m.duration_seconds,m.radiant_win
      FROM public.matches m WHERE m.is_pro IS TRUE AND m.ingest_state='accepted' AND m.radiant_win IS NOT NULL
       AND m.duration_seconds>0 AND m.started_at>=${new Date(cutoff.getTime()-windowMs)}
       AND m.started_at<${cutoff} AND m.started_at+make_interval(secs=>m.duration_seconds)<=${cutoff}
       AND EXISTS(SELECT 1 FROM public.match_players p WHERE p.match_id=m.id AND p.source_account_id=ANY(${accounts}::bigint[]))
    )
    SELECT m.*,r.id AS receipt,r.fetched_at,r.payload_sha256,r.lanes,
      (SELECT jsonb_agg(jsonb_build_object('accountId',p.source_account_id::text,'playerSlot',p.player_slot) ORDER BY p.player_slot)
        FROM public.match_players p WHERE p.match_id=m.id) AS slots
    FROM selected m LEFT JOIN public.preparation_role_receipts r ON r.canonical_match_id=m.id
    WHERE r.fetched_at IS NULL OR r.fetched_at<=${cutoff}
    ORDER BY m.started_at DESC,m.id DESC`.execute(tx)).rows;
    return {cutoff,maps};
  });
}

function lanesFor(map){
  const payload=RoleLanePayloadSchema.safeParse(map.lanes);
  if(!payload.success||!map.receipt||map.fetched_at.getTime()<map.started_at.getTime()+map.duration_seconds*1000)return null;
  const raw=payload.data;
  if(raw.match_id!==map.id||raw.start_time*1000!==map.started_at.getTime()||raw.duration!==map.duration_seconds||
    raw.radiant_win!==map.radiant_win||raw.players.length!==10)return null;
  const players=map.slots.map(({playerSlot,accountId})=>{
    const row=raw.players.find(p=>p.player_slot===playerSlot&&p.account_id===accountId);
    return row?{playerSlot,accountId,laneRole:row.lane_role??null,gpm:row.gold_per_min??null}:null;
  });
  return players.every(Boolean)?players:null;
}

export function summarize(accounts,maps){
  const counts=new Map(accounts.map(id=>[id,0]));
  const evidence=accounts.map(()=>new Map()),sides=[];
  let exact=0,usable=0;
  for(const map of maps){
    if(map.slots?.length!==10||new Set(map.slots.map(p=>p.accountId)).size!==10||
       map.slots.some((p,i)=>p.playerSlot!==(i<5?i:i+123)))continue;
    for(const {accountId} of map.slots)if(counts.has(accountId))counts.set(accountId,counts.get(accountId)+1);
    const base=[0,128].find(b=>map.slots.filter(p=>p.playerSlot>=b&&p.playerSlot<b+5).every(p=>counts.has(p.accountId)));
    if(base===undefined)continue;
    exact++;
    const lanes=lanesFor(map);
    if(!lanes)continue;
    const side=lanes.filter(p=>p.playerSlot>=base&&p.playerSlot<base+5);
    const positions=estimateLaneRoles(side,base);
    let known=0;
    for(const p of side){
      const rolePos=positions.get(p.playerSlot);
      if(rolePos&&counts.get(p.accountId)<=20){
        evidence[accounts.indexOf(p.accountId)].set(map.id,{rolePos});
        known++;
      }
    }
    if(known===5)usable++;
    if(known)sides.push({matchId:map.id,startedAt:map.started_at.toISOString(),receiptId:map.receipt,
      fetchedAt:map.fetched_at.toISOString(),payloadSha256:map.payload_sha256,side});
  }
  const stable=stableFivePositions(evidence);
  const proof=stable?{policy,source:'descriptive_opendota',basis:'lane_gpm_estimate',sides,
    lineup:accounts.map((accountId,i)=>({accountId,rolePos:stable.positions[i]}))}:null;
  return {exact,usable,report:{policy,counts:Object.fromEntries(counts),proof}};
}

// A demand is a subscription. Deduplicate across stages, including negative results.
export async function refreshHistory(db,archive){
  return db.transaction().execute(async tx=>{
    await sql`SET LOCAL lock_timeout='3s'`.execute(tx);
    const [lock]=(await sql`SELECT pg_try_advisory_xact_lock(304091,318) AS held`.execute(tx)).rows;
    if(!lock.held)return {status:'busy'};
    const due=(await sql`SELECT d.accounts FROM preparation_authority.history_demand d
      JOIN preparation_authority.worker_stages s USING(stage)
      JOIN preparation_authority.worker_results w USING(stage,provider_team_id)
      LEFT JOIN preparation_authority.current_general_lineups g ON g.provider_team_id=d.provider_team_id
      LEFT JOIN preparation_authority.history_coverage c ON c.accounts=d.accounts
      WHERE s.watch_until>now() AND s.failure IS NULL AND g.revision IS NOT DISTINCT FROM w.general_revision
        AND (c.checked_at IS NULL OR c.checked_at<=now()-interval '15 minutes')
      GROUP BY d.accounts,c.checked_at ORDER BY c.checked_at NULLS FIRST,d.accounts LIMIT 20`.execute(tx)).rows;
    if(!due.length)return {status:'idle'};
    const ids=new Set();
    for(const {accounts} of due){
      if(new Set(accounts).size!==5||key(accounts)!==JSON.stringify(accounts))throw Error('invalid_demand');
      for(const id of accounts)ids.add(Steam32Schema.parse(id));
    }
    const {cutoff,maps}=await readArchive(archive,[...ids]);
    const result={status:'completed',fives:due.length,withExactFive:0,stable:0};
    for(const {accounts} of due){
      const {exact,usable,report}=summarize(accounts,maps);
      if(exact)result.withExactFive++;
      if(report.proof)result.stable++;
      await sql`INSERT INTO preparation_authority.history_coverage(accounts,checked_at,exact_maps,usable_maps,stable,report)
        VALUES(${key(accounts)}::jsonb,${cutoff},${exact},${usable},${!!report.proof},${JSON.stringify(report)}::jsonb)
        ON CONFLICT(accounts) DO UPDATE SET checked_at=excluded.checked_at,exact_maps=excluded.exact_maps,
          usable_maps=excluded.usable_maps,stable=excluded.stable,report=excluded.report`.execute(tx);
    }
    return result;
  });
}

// Call only after a fresh preview under the general-team lock. Never persist as an owner template.
export async function archiveRoles(tx,preview){
  const {selection,proofs,checkedAt}=preview;
  if(preview.status!=='review'||preview.reasons.length!==1||preview.reasons[0]!=='roles_missing'||
     !selection||!proofs||proofs.roles||selection.players.some(p=>p.rolePos!==null))return null;
  const accounts=key(selection.players.map(p=>p.accountId));
  const [cached]=(await sql`SELECT checked_at,report FROM preparation_authority.history_coverage
    WHERE accounts=${accounts}::jsonb AND stable AND checked_at<=${checkedAt}::timestamptz
      AND checked_at>clock_timestamp()-interval '15 minutes'`.execute(tx)).rows;
  const proof=cached?.report.proof;
  if(!proof||proof.policy!==policy||key(proof.lineup.map(p=>p.accountId))!==accounts||
     proof.sides.some(s=>Date.parse(s.startedAt)<Date.parse(checkedAt)-windowMs))return null;
  const roleProofSha256=createHash('sha256').update(canonicalContextJson(proof)).digest('hex');
  return {
    selection:PreparationSelectionSchema.parse({...selection,policyVersion:policy,source:{...selection.source,roleProofSha256},
      players:selection.players.map(p=>({...p,rolePos:proof.lineup.find(r=>r.accountId===p.accountId).rolePos}))}),
    proofs:{...proofs,roles:proof,archiveCheckedAt:cached.checked_at.toISOString()}
  };
}
