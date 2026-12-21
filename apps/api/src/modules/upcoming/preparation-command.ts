import {createHash} from 'node:crypto';
import {PreparationCommandSchema,PreparationWriteSchema,PreparationSelectionSchema,type PreparationCommand} from '@dota/contracts';
import {sql,PreparationAuthority,PreparationAuthorityError,canonicalContextJson,type Db} from '@dota/db';
import type {AppConfig} from '../../config.js';
import {UpcomingService} from './service.js';
import {PreparationPreview,type PreparationPreviewResult} from './preparation-preview.js';
import {AutomaticLineupRoles} from '../catalog/automatic-lineup-roles.js';
import {RoleProfileService} from '../catalog/role-profile-service.js';

type Saved=Awaited<ReturnType<PreparationAuthority['automatic']>>;
type Result=(Saved&{evidenceSha256:string;replayed:boolean})|{status:'review'|'unavailable';reasons:string[];replayed:false};
const digest=(body:string)=>createHash('sha256').update(body).digest('hex');
const stopped=(p:PreparationPreviewResult):Result=>({status:p.status==='unavailable'?'unavailable':'review',reasons:p.reasons,replayed:false});
const canInfer=(p:PreparationPreviewResult)=>p.status==='review'&&p.reasons.length===1&&p.reasons[0]==='roles_missing';
const lockSet=(p:PreparationPreviewResult)=>canonicalContextJson({teamId:p.teamId,
 players:p.selection?.players.map(({providerPlayerId,accountId})=>({providerPlayerId,accountId})),
 entrants:p.proofs?.roster.snapshot.data.flatMap(t=>t.players.map(r=>r.providerPlayerId)).sort()});

/** Internal automatic command, not an HTTP endpoint. Never accepts caller-supplied roles/proofs.
 * Source refresh runs outside database locks; validation, evidence and decision commit together. */
export class PreparationCommandService{
 private readonly upcoming:UpcomingService;
 constructor(private readonly db:Db,private readonly config:AppConfig,fetcher?:(url:URL,init:RequestInit)=>Promise<Response>){
  this.upcoming=new UpcomingService(db,config.PANDASCORE_API_TOKEN,fetcher);
 }
 private async actorAndRequest(tx:Db,owner:string,command:PreparationCommand){
  if(!(await sql`SELECT id FROM app_users WHERE id=${owner}::uuid AND is_active AND account_role='owner' FOR SHARE`.execute(tx)).rows.length)
   throw new PreparationAuthorityError('owner_unavailable');
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`preparation-request:${owner}:${command.requestId}`},0))`.execute(tx);
 }
 private async replay(tx:Db,owner:string,input:PreparationCommand):Promise<Result|null>{
  const row=(await sql<{command:unknown;same:boolean|null;evidence_sha256:string|null}>`SELECT r.command,v.input=${JSON.stringify(input)}::jsonb AS same,v.evidence_sha256
   FROM preparation_authority.requests r LEFT JOIN preparation_authority.validation_receipts v USING(owner_id,request_id)
   WHERE r.owner_id=${owner}::uuid AND r.request_id=${input.requestId}::uuid`.execute(tx)).rows[0];
  if(!row)return null;
  if(!row.same||!row.evidence_sha256)throw new PreparationAuthorityError('request_conflict');
  const stored=row.command as {origin?:unknown;command?:unknown};
  if(stored.origin!=='automatic')throw new PreparationAuthorityError('request_conflict');
  const result=await new PreparationAuthority(tx).automatic(owner,PreparationWriteSchema.parse(stored.command));
  return {...result,evidenceSha256:row.evidence_sha256,replayed:true};
 }
 private async revision(tx:Db,owner:string,input:PreparationCommand){
  const current=await new PreparationAuthority(tx).current(owner,input.scope);
  if((current?.revision??0)!==input.expectedRevision)throw new PreparationAuthorityError('revision_conflict');
 }
 async run(owner:string,raw:PreparationCommand):Promise<Result>{
  const input=PreparationCommandSchema.parse(raw);
  const replay=await this.db.transaction().execute(async tx=>{
   await sql`SET LOCAL lock_timeout='5s'`.execute(tx);
   await this.actorAndRequest(tx,owner,input);
   const previous=await this.replay(tx,owner,input);if(previous)return previous;
   await this.revision(tx,owner,input);return null;
  });
  if(replay)return replay;
  // The existing cache lease, durable budget, retries and Retry-After govern this request.
  await this.upcoming.refreshTournamentForPreparation(input.scope.tournamentId);
  return this.db.transaction().execute(async tx=>{
   await sql`SET LOCAL lock_timeout='5s'`.execute(tx);
   await sql`SET LOCAL statement_timeout='15s'`.execute(tx);
   await this.actorAndRequest(tx,owner,input);
   const previous=await this.replay(tx,owner,input);if(previous)return previous;
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`preparation-scope:${owner}:${input.scope.tournamentId}:${input.scope.providerTeamId}`},0))`.execute(tx);
   await this.revision(tx,owner,input);
   const inspector=new PreparationPreview(tx),initial=await inspector.inspect(owner,input.scope);
   if((initial.status!=='ready'&&!canInfer(initial))||!initial.teamId||!initial.proofs||!initial.selection)return stopped(initial);
   // Match the deployed legacy writer order; no provider work occurs while these locks are held.
   for(const name of [`lineup-template-team:${initial.teamId}`,`catalogue-binding:${owner}:${input.scope.providerTeamId}`,
    ...[...new Set(initial.proofs.roster.snapshot.data.flatMap(t=>t.players.map(p=>p.providerPlayerId)))].sort((a,b)=>a.localeCompare(b)).map(id=>`player-link:${owner}:${id}`),
    ...initial.selection.players.map(p=>p.accountId).sort().map(id=>`identity:${id}`)])
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${name},0))`.execute(tx);
   await sql`SELECT cache_key FROM upcoming_source_cache WHERE cache_key=${'tournament:'+input.scope.tournamentId} FOR SHARE`.execute(tx);
   const preview=await inspector.inspect(owner,input.scope);
   if(lockSet(initial)!==lockSet(preview))return {status:'review',reasons:['inputs_changed_retry'],replayed:false};
   if(canInfer(preview)&&preview.teamId&&preview.proofs&&preview.selection){
    const selected=preview.proofs.identities.map(p=>({playerId:p.rows[0]!.playerId,accountId:p.rows[0]!.accountId}));
    const inferred=await new AutomaticLineupRoles(tx,new RoleProfileService(tx,this.config)).infer(owner,preview.teamId,selected,preview.checkedAt);
    if(inferred){
     const roles={kind:'automatic' as const,...inferred};
     preview.proofs.roles=roles;
     preview.selection=PreparationSelectionSchema.parse({...preview.selection,policyVersion:'preparation-exact-five-pro-roles-v1',
      players:preview.selection.players.map(p=>({...p,rolePos:inferred.lineup.find(r=>r.playerId===preview.proofs!.identities.find(i=>i.providerPlayerId===p.providerPlayerId)!.rows[0]!.playerId)!.rolePos})),
      source:{...preview.selection.source,roleProofSha256:digest(canonicalContextJson(roles))}});
     preview.status='ready';preview.reasons=[];
    }
   }
   if(preview.status!=='ready'||!preview.selection||!preview.proofs)return stopped(preview);
   // Expiry can pass while waiting for locks or computing roles.
   const fresh=(await sql<{fresh:boolean}>`SELECT expires_at>clock_timestamp() AND
    (${preview.selection.source.fetchedAt}::timestamptz+interval '5 minutes')>clock_timestamp() AS fresh
    FROM upcoming_source_cache WHERE cache_key=${'tournament:'+input.scope.tournamentId}`.execute(tx)).rows[0];
   if(!fresh?.fresh)return {status:'unavailable',reasons:['source_stale'],replayed:false};
   const result=await new PreparationAuthority(tx).automatic(owner,{...input,selection:preview.selection});
   const evidence=canonicalContextJson({format:'preparation-validation-v1',checkedAt:preview.checkedAt,scope:input.scope,basis:preview.basis,proofs:preview.proofs});
   const evidenceSha256=digest(evidence);
   await sql`INSERT INTO preparation_authority.validation_receipts(owner_id,request_id,input,evidence_text,evidence_sha256)
    VALUES(${owner}::uuid,${input.requestId}::uuid,${JSON.stringify(input)}::jsonb,${evidence},${evidenceSha256})`.execute(tx);
   return {...result,evidenceSha256,replayed:false};
  });
 }
}
