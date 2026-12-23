import {createHash} from 'node:crypto';
import {sql,PlayerCatalogueRepository,readAccountEvidence,resolveIdentity,canonicalContextJson,type Db} from '@dota/db';
import {PreparationScopeSchema,PreparationSelectionSchema,RostersCacheDataSchema,RosterCatalogueBindingSchema,rosterOverlaps,
 type PreparationScope,type PreparationWrite,type StoredAccountEvidence} from '@dota/contracts';
import {TemplateLineupSchema,LineupTemplateScopeSchema} from '../catalog/lineup-templates-contract.js';
import type {AutomaticLineupRoles} from '../catalog/automatic-lineup-roles.js';
import {GeneralLineups,matchesGeneral} from '../lineup-sync/general.js';
import {stageReceipt,verifyStageAccounts} from './stage-account-proof.js';

const POLICY='preparation-existing-evidence-v1';
const MAX_SOURCE_AGE_MS=5*60*1000; // Same freshness boundary as the existing roster cache.
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const proofHash=(value:unknown)=>digest(canonicalContextJson(value));
type Snapshot=ReturnType<typeof RostersCacheDataSchema.parse>;
type Link=Awaited<ReturnType<PlayerCatalogueRepository['link']>>;
type RoleProof={id:string;revision:number;ownerId:string;confirmedAt:string;scope:unknown;lineup:ReturnType<typeof TemplateLineupSchema.parse>};
type AutomaticProof={kind:'automatic'}&NonNullable<Awaited<ReturnType<AutomaticLineupRoles['infer']>>>;
type Proofs={roster:{observationId:string;snapshotSha256:string;snapshot:Snapshot};
 stageAccounts?:NonNullable<Awaited<ReturnType<typeof verifyStageAccounts>>>;
 identities:{providerPlayerId:string;token:string;rows:Link['rows']}[];accountEvidence:StoredAccountEvidence[];
 roles:RoleProof|AutomaticProof|null;binding:ReturnType<typeof RosterCatalogueBindingSchema.parse>|null};
export type PreparationPreviewResult={scope:PreparationScope;checkedAt:string;status:'ready'|'review'|'unavailable';reasons:string[];
 basis:'owner_selection'|'verified_links'|'registered_five'|null;teamId:string|null;selection:PreparationWrite['selection']|null;proofs:Proofs|null};
export class PreparationPreviewError extends Error{constructor(readonly code:'owner_unavailable'){super(code);}}

export async function entrantOverlap(tx:Db,ownerId:string,snapshot:Snapshot,team:string,
 selected:readonly {providerPlayerId:string;playerId:string;accountId:string}[]){
   const otherIds=[...new Set(snapshot.data.filter(t=>t.providerTeamId!==team).flatMap(t=>t.players.map(p=>p.providerPlayerId)))];
   if(otherIds.some(id=>selected.some(p=>p.providerPlayerId===id)))return true;
   if(otherIds.length){
    // Same latest-link/legacy fallback as PlayerCatalogueRepository.link, batched for
    // the whole opposing registration instead of one database round trip per player.
    const overlap=(await sql<{found:boolean}>`WITH global_links AS (
      SELECT DISTINCT ON(external_player_id) external_player_id::text AS provider_id,player_id::text AS player_id,account_id
      FROM provider_player_links WHERE owner_user_id=${ownerId}::uuid AND external_player_id=ANY(${otherIds}::bigint[])
      ORDER BY external_player_id,id DESC
     ), current_bindings AS (
      SELECT DISTINCT ON(provider_team_id) binding FROM expected_roster_catalogue_bindings
      WHERE owner_user_id=${ownerId}::uuid ORDER BY provider_team_id,revision DESC
     ), candidates AS (
      SELECT * FROM global_links UNION ALL
      SELECT p->>'providerPlayerId',p->>'playerId',p->>'accountId' FROM current_bindings c
      CROSS JOIN LATERAL jsonb_array_elements(c.binding->'players') p
      WHERE p->>'providerPlayerId'=ANY(${otherIds}::text[]) AND NOT EXISTS(SELECT 1 FROM global_links g WHERE g.provider_id=p->>'providerPlayerId')
     ) SELECT EXISTS(SELECT 1 FROM candidates WHERE account_id=ANY(${selected.map(p=>p.accountId)}::text[])
       OR player_id=ANY(${selected.map(p=>p.playerId)}::text[])) AS found`.execute(tx)).rows[0]!;
    return overlap.found;
   }
   return false;
}

/** Read-only preparation of current expected lineups. No network, owner writes, queueing or model use.
 * Output is a diagnostic bundle, never an authorization to apply it later without revalidation. */
export class PreparationPreview{
 constructor(private readonly db:Db){}
 async read(ownerId:string,input:PreparationScope):Promise<PreparationPreviewResult>{
  const scope=PreparationScopeSchema.parse(input);
  return this.db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
   await sql`SET TRANSACTION READ ONLY`.execute(tx);
   return new PreparationPreview(tx).inspect(ownerId,scope);
  });
 }
 /** Internal inspection within the command's guarded transaction; it performs no writes. */
 async inspect(ownerId:string,input:PreparationScope,workerReceipt?:string):Promise<PreparationPreviewResult>{
   if(!this.db.isTransaction)throw Error('preparation_transaction_required');
   const tx=this.db,scope=PreparationScopeSchema.parse(input);
   const {now}=(await sql<{now:Date}>`SELECT clock_timestamp() AS now`.execute(tx)).rows[0]!;
   const checkedAt=now.toISOString();
   const result:PreparationPreviewResult={scope,checkedAt,status:'review',reasons:[],basis:null,teamId:null,selection:null,proofs:null};
   const stop=(reason:string,status:PreparationPreviewResult['status']='review')=>({...result,status,reasons:[reason]});
   if(!(await sql`SELECT id FROM app_users WHERE id=${ownerId}::uuid AND is_active AND account_role='owner'`.execute(tx)).rows.length)
    throw new PreparationPreviewError('owner_unavailable');
   const key='tournament:'+scope.tournamentId;
   const archivedWorker=workerReceipt===undefined?undefined:(await sql<{id:string;snapshot_text:string;snapshot_sha256:string;fetched_at:Date}>`
    SELECT id::text,body AS snapshot_text,digest AS snapshot_sha256,fetched_at FROM preparation_authority.worker_rosters
    WHERE stage=${scope.tournamentId} AND id=${workerReceipt} AND recorded_at<=clock_timestamp()
    AND id=(SELECT max(id) FROM preparation_authority.worker_rosters WHERE stage=${scope.tournamentId})`.execute(tx)).rows[0];
   if(workerReceipt!==undefined&&!archivedWorker)return stop('source_receipt_missing','unavailable');
   const cache=archivedWorker?{payload:JSON.parse(archivedWorker.snapshot_text),expires_at:new Date(archivedWorker.fetched_at.getTime()+MAX_SOURCE_AGE_MS)}
    :(await sql<{payload:unknown;expires_at:Date|null}>`SELECT payload,expires_at FROM upcoming_source_cache WHERE cache_key=${key}`.execute(tx)).rows[0];
   if(!cache)return stop('source_missing','unavailable');
   const parsed=RostersCacheDataSchema.safeParse(cache.payload);
   if(!parsed.success)return stop('source_invalid','unavailable');
   const snapshot=parsed.data,{source}=snapshot;
   if(source.endpoint!==`/tournaments/${scope.tournamentId}/rosters`||source.fetchedAt>checkedAt)return stop('source_invalid','unavailable');
   if(!cache.expires_at||cache.expires_at<=now||now.getTime()-Date.parse(source.fetchedAt)>=MAX_SOURCE_AGE_MS)
    return stop('source_stale','unavailable');
   if(archivedWorker&&source.fetchedAt!==archivedWorker.fetched_at.toISOString())return stop('source_receipt_mismatch','unavailable');
   const receipt=archivedWorker??(await sql<{id:string;snapshot_text:string;snapshot_sha256:string}>`SELECT id::text,snapshot_text,snapshot_sha256
    FROM upcoming_source_observations WHERE cache_key=${key} AND provider='pandascore' AND source_endpoint=${source.endpoint}
     AND source_payload_sha256=${source.payloadSha256} AND source_fetched_at=${source.fetchedAt}::timestamptz AND recorded_at<=clock_timestamp()
    ORDER BY upcoming_source_observations.id DESC LIMIT 1`.execute(tx)).rows[0];
   if(!receipt)return stop('source_receipt_missing','unavailable');
   let archived:unknown;
   try{archived=JSON.parse(receipt.snapshot_text);}catch{return stop('source_receipt_mismatch','unavailable');}
   const archive=RostersCacheDataSchema.safeParse(archived);
   if(digest(receipt.snapshot_text)!==receipt.snapshot_sha256||!archive.success||canonicalContextJson(archive.data)!==canonicalContextJson(snapshot))
    return stop('source_receipt_mismatch','unavailable');
   if(new Set(snapshot.data.map(t=>t.providerTeamId)).size!==snapshot.data.length)return stop('source_duplicate_team');
   const team=snapshot.data.find(t=>t.providerTeamId===scope.providerTeamId);
   if(!team)return stop('team_not_in_roster');
   if(new Set(team.players.map(p=>p.providerPlayerId)).size!==team.players.length)return stop('source_duplicate_player');
   if(rosterOverlaps(snapshot.data,team).length)return stop('entrant_overlap');

   // A scoped choice takes precedence even if invalid; do not silently fall back to a general five.
   const row=(await sql<{binding:unknown;recorded_at:Date}>`SELECT binding,recorded_at FROM expected_roster_catalogue_bindings
    WHERE owner_user_id=${ownerId}::uuid AND provider_team_id=${scope.providerTeamId}
     AND (binding#>>'{source,tournamentId}'=${scope.tournamentId} OR binding#>>'{source,tournamentId}' IS NULL)
    ORDER BY (binding#>>'{source,tournamentId}' IS NOT NULL) DESC,revision DESC LIMIT 1`.execute(tx)).rows[0];
   const binding=row?RosterCatalogueBindingSchema.safeParse(row.binding):null;
   if(binding&&!binding.success)return stop('saved_five_invalid');
   const saved=binding?.success?binding.data:null;
   if(saved&&(row!.recorded_at>now||saved.recordedAt>checkedAt))return stop('saved_five_invalid');
   const general=archivedWorker?await new GeneralLineups(fn=>fn(tx)).current(scope.providerTeamId):undefined;
   if(general&&saved&&!saved.source.tournamentId&&!matchesGeneral(saved.players,general))return stop('shared_accounts_changed');
   // The operator's shared five may be newer than the local catalogue replica.
   // Reuse only exact provider IDs; a nickname or four known players are insufficient.
   const sharedOnly=general&&!saved?general:null;
   const currentEvidence=async(accounts:string[])=>(await readAccountEvidence(tx,accounts)).filter(e=>e.fetchedAt<=checkedAt&&
     (e.knownAt===null||e.knownAt<=checkedAt)&&(e.eventAt===null||e.eventAt<=checkedAt)).sort((a,b)=>a.observationId.localeCompare(b.observationId));
   if(sharedOnly){
    if(team.players.length!==5||!team.players.every(p=>sharedOnly.accounts.some(a=>a.providerPlayerId===p.providerPlayerId)))
     return stop('shared_accounts_changed');
    const shared=(await sql`SELECT 1 FROM preparation_authority.current_general_lineups
      WHERE provider_team_id=${scope.providerTeamId} AND revision=${sharedOnly.revision} AND bound_at<=${now}`.execute(tx)).rows;
    if(!shared.length)return stop('shared_accounts_changed');
    const reverseConflict=await sql`WITH latest AS (
      SELECT DISTINCT ON(external_player_id) external_player_id,account_id FROM provider_player_links
      WHERE owner_user_id=${ownerId}::uuid ORDER BY external_player_id,id DESC)
      SELECT 1 FROM latest WHERE account_id=ANY(${sharedOnly.accounts.map(p=>p.accountId)}::text[])
       AND NOT (external_player_id=ANY(${team.players.map(p=>p.providerPlayerId)}::bigint[])) LIMIT 1`.execute(tx);
    if(reverseConflict.rows.length)return stop('account_link_conflict');
   }
   if(archivedWorker&&team.players.length!==5&&(!saved||saved.source.selectionBasis))return stop('five_requires_selection');
   const chosen=saved?.players.map(p=>p.providerPlayerId)??team.players.map(p=>p.providerPlayerId);
   if(chosen.length!==5||new Set(chosen).size!==5)return stop('five_requires_selection');
   if(chosen.some(id=>!team.players.some(p=>p.providerPlayerId===id)))return stop('saved_five_changed');
   const sharedFacts=sharedOnly?await currentEvidence(sharedOnly.accounts.map(p=>p.accountId)):null;
   const links=new PlayerCatalogueRepository(tx),identities:Proofs['identities']=[];
   const selected:{providerPlayerId:string;accountId:string;playerId:string}[]=[];
   const unresolved=new Map<string,string>();
   let stageAccounts:Proofs['stageAccounts'];
   for(const providerPlayerId of [...chosen].sort()){
    const link=await links.link(ownerId,providerPlayerId);
    const pair=sharedOnly?.accounts.find(p=>p.providerPlayerId===providerPlayerId);
    if(!link.rows.length&&pair&&sharedOnly&&sharedFacts){
     const identity=resolveIdentity(sharedFacts,pair.accountId,null);
     if(identity.status!=='verified'||!identity.playerId)return stop(identity.status==='conflict'?'identity_conflict':'identity_unverified');
     const row={accountId:pair.accountId,playerId:identity.playerId,decisionId:'general:'+scope.providerTeamId+':'+sharedOnly.revision};
     identities.push({providerPlayerId,token:proofHash({providerPlayerId,row}),rows:[row]});
     selected.push({providerPlayerId,accountId:row.accountId,playerId:row.playerId});
     continue;
    }
    if(!link.rows.length&&archivedWorker&&!saved&&!general){
     unresolved.set(providerPlayerId,link.token);
     continue;
    }
    if(link.rows.length!==1)return stop(link.rows.length?'account_link_conflict':'account_link_missing');
    const current=link.rows[0]!;
    if(pair&&pair.accountId!==current.accountId)return stop('shared_accounts_changed');
    const old=saved?.players.find(p=>p.providerPlayerId===providerPlayerId);
    if(old&&(old.accountId!==current.accountId||old.playerId!==current.playerId))return stop('saved_account_changed');
    // Future imported decisions are not current confirmations.
    const [kind,id]=current.decisionId.split(':');
    const time=kind==='global'?(await sql<{at:Date}>`SELECT recorded_at AS at FROM provider_player_links WHERE id=${id}::bigint`.execute(tx)).rows[0]:
     (await sql<{at:Date}>`SELECT recorded_at AS at FROM expected_roster_catalogue_bindings WHERE id=${id}::bigint`.execute(tx)).rows[0];
    if(!time||time.at>now)return stop('account_link_invalid');
    identities.push({providerPlayerId,token:link.token,rows:link.rows});
    selected.push({providerPlayerId,accountId:current.accountId,playerId:current.playerId});
   }
   if(unresolved.size){
    if(selected.length<3)return stop('account_link_missing');
    // Older installations can run without the optional read grant.
    const access=await sql`SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='tournament_maps' AND c.relname='available' AND c.relkind='v'
      AND has_schema_privilege(n.oid,'USAGE') AND has_table_privilege(c.oid,'SELECT')
      AND has_column_privilege('public.stage_history_organizations','revoked_at','SELECT')
      AND has_column_privilege('public.tournament_history_organizations','revoked_at','SELECT')`.execute(tx);
    if(!access.rows.length)return stop('account_link_missing');
    const receipt=await stageReceipt(tx,scope.tournamentId);
    const proof=receipt&&await verifyStageAccounts(tx,ownerId,snapshot.data,team.providerTeamId,selected,receipt,checkedAt);
    if(!proof)return stop('account_link_missing');
    const reserved=await sql`SELECT 1 FROM preparation_authority.current_general_lineups g
     CROSS JOIN LATERAL jsonb_array_elements(g.accounts) p
     WHERE p->>'providerPlayerId'=ANY(${[...unresolved.keys()]}::text[])
       OR p->>'accountId'=ANY(${proof.accounts.map(p=>p.accountId)}::text[]) LIMIT 1`.execute(tx);
    if(reserved.rows.length)return stop('account_link_conflict');
    stageAccounts=proof;
    // Keep the full receipt for audit. Polling the same maps or adding an unrelated
    // match to the league must not create another automatic lineup revision.
    const decisionId='stage:'+scope.tournamentId+':'+proofHash({policy:proof.policy,league:proof.leagueId,
     team:proof.externalTeamId,anchors:proof.anchors,maps:[...proof.maps].sort((a,b)=>a.mapId.localeCompare(b.mapId))});
    for(const entry of proof.accounts){
     const {providerPlayerId,accountId,playerId}=entry;
     identities.push({providerPlayerId,token:unresolved.get(providerPlayerId)!,
      rows:[{accountId,playerId,decisionId}]});
     selected.push(entry);
    }
    selected.sort((a,b)=>a.providerPlayerId.localeCompare(b.providerPlayerId));
   }
   if(new Set(selected.map(p=>p.accountId)).size!==5||new Set(selected.map(p=>p.playerId)).size!==5)return stop('duplicate_identity');
   const evidence=sharedFacts??await currentEvidence(selected.map(p=>p.accountId));
   for(const p of selected){
    const identity=resolveIdentity(evidence,p.accountId,null);
    if(identity.status!=='verified'||identity.playerId!==p.playerId)return stop(identity.status==='conflict'?'identity_conflict':'identity_unverified');
   }
   if(await entrantOverlap(tx,ownerId,snapshot,scope.providerTeamId,selected))return stop('entrant_overlap');
   if(archivedWorker){
    const others=snapshot.data.filter(t=>t.providerTeamId!==scope.providerTeamId).flatMap(t=>t.players.map(p=>p.providerPlayerId));
    if(others.length&&(await sql`SELECT 1 FROM preparation_authority.current_general_lineups g
      CROSS JOIN LATERAL jsonb_array_elements(g.accounts) p
      WHERE p->>'providerPlayerId'=ANY(${others}::text[]) AND p->>'accountId'=ANY(${selected.map(p=>p.accountId)}::text[]) LIMIT 1`.execute(tx)).rows.length)
     return stop('entrant_overlap');
   }
   const mapped=(await sql<{team_id:string}>`SELECT team_id FROM provider_team_catalogue WHERE provider='pandascore' AND external_team_id=${scope.providerTeamId}`.execute(tx)).rows;
   const teamId=saved?.teamId??(mapped.length===1?mapped[0]!.team_id:null);
   // The VPS can look up exact same-side pro maps by five accounts alone.
   // Never manufacture a local team or borrow another organization's template.
   if(!teamId&&(!archivedWorker||mapped.length!==0))return stop('organization_unresolved');
   result.teamId=teamId;result.basis=stageAccounts?'registered_five':saved&&!saved.source.selectionBasis?'owner_selection':'verified_links';
   const roles=teamId?(await sql<{id:string;revision:number;owner_user_id:string;lineup:unknown;request:unknown;confirmed_at:Date}>`
    SELECT id::text,revision,owner_user_id,lineup,request,confirmed_at FROM owner_lineup_templates WHERE team_id=${teamId}
     AND (request->'scope' IS NULL OR (request#>>'{scope,tournamentId}'=${scope.tournamentId} AND request#>>'{scope,providerTeamId}'=${scope.providerTeamId}))
    ORDER BY (request->'scope' IS NOT NULL) DESC,revision DESC LIMIT 1`.execute(tx)).rows[0]:undefined;
   let roleProof:RoleProof|null=null;
   if(archivedWorker&&!(roles?.request as {scope?:unknown}|undefined)?.scope){
    if(!general?.lineup||!general.roles_confirmed_at)result.reasons.push('roles_missing');
    else if(!matchesGeneral(selected,general)||general.roles_confirmed_at>now)result.reasons.push('saved_roles_changed');
    else roleProof={id:'general:'+scope.providerTeamId,revision:general.revision,ownerId,confirmedAt:general.roles_confirmed_at.toISOString(),scope:null,
     lineup:general.lineup.map(p=>({playerId:selected.find(s=>s.providerPlayerId===p.providerPlayerId)!.playerId,rolePos:p.role}))};
   }else if(roles){
    const lineup=TemplateLineupSchema.safeParse(roles.lineup),rawScope=(roles.request as {scope?:unknown})?.scope;
    const roleScope=rawScope===undefined?null:LineupTemplateScopeSchema.safeParse(rawScope);
    if(roles.owner_user_id!==ownerId||roles.confirmed_at>now||!lineup.success||!lineup.data.every(p=>selected.some(s=>s.playerId===p.playerId))||
      (roleScope&&(!roleScope.success||!saved||roleScope.data.bindingRevision!==saved.revision)))result.reasons.push('saved_roles_changed');
    else roleProof={id:roles.id,revision:roles.revision,ownerId,confirmedAt:roles.confirmed_at.toISOString(),scope:roleScope?.success?roleScope.data:null,lineup:lineup.data};
   }else result.reasons.push('roles_missing');
   const proofs:Proofs={roster:{observationId:archivedWorker?'worker:'+receipt.id:receipt.id,snapshotSha256:receipt.snapshot_sha256,snapshot},identities,accountEvidence:evidence,roles:roleProof,binding:saved,...(stageAccounts?{stageAccounts}:{})};
   result.selection=PreparationSelectionSchema.parse({players:selected.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,
    rolePos:roleProof?.lineup.find(r=>r.playerId===p.playerId)?.rolePos??null})),source:{rosterSha256:source.payloadSha256,
     identityProofSha256:proofHash({identities,accountEvidence:evidence}),roleProofSha256:roleProof?proofHash(roleProof):null,
     observedAt:source.fetchedAt,knownAt:source.knownAt,fetchedAt:source.fetchedAt},policyVersion:POLICY});
   result.proofs=proofs;result.status=result.reasons.length?'review':'ready';return result;
 }
}
