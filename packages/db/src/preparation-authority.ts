import {PreparationScopeSchema,PreparationWriteSchema,PreparationDecisionSchema,
 type PreparationScope,type PreparationWrite,type PreparationDecision} from '@dota/contracts';
import {sql,type Db,type Executor} from './index.js';

export class PreparationAuthorityError extends Error{
 constructor(readonly code:'owner_unavailable'|'revision_conflict'|'request_conflict'|'manual_protected'|'future_source'|'stale_source'){
  super(code);this.name='PreparationAuthorityError';
 }
}
type Row={tournament_id:string;provider_team_id:string;revision:number;origin:'owner'|'automatic';selection:unknown;recorded_at:Date};
type Result={status:'saved'|'unchanged';decision:PreparationDecision};
function parsed(row:Row){return PreparationDecisionSchema.parse({scope:{tournamentId:row.tournament_id,providerTeamId:row.provider_team_id},
 revision:row.revision,origin:row.origin,selection:row.selection,recordedAt:row.recorded_at.toISOString()});}
async function read(db:Executor,owner:string,scope:PreparationScope,revision?:number){
 const rows=(await sql<Row>`SELECT d.tournament_id::text,d.provider_team_id::text,d.revision,d.origin,d.selection,d.recorded_at
  FROM preparation_authority.decisions d
  JOIN preparation_authority.heads h USING(owner_id,tournament_id,provider_team_id)
  WHERE d.owner_id=${owner}::uuid AND d.tournament_id=${scope.tournamentId}::bigint AND d.provider_team_id=${scope.providerTeamId}::bigint
    AND d.revision=coalesce(${revision??null}::integer,h.revision)`.execute(db)).rows;
 return rows[0]?parsed(rows[0]):null;
}

/** Internal persistence boundary. The server validates identity/source evidence before writing.
 * No HTTP input may select origin; an authenticated owner handler and a trusted worker call
 * separate methods. These records are not consumed by forecasts until the cutover is accepted. */
export class PreparationAuthority{
 constructor(private readonly db:Db,private readonly actorLock:'direct'|'restricted'='direct'){}
 current(ownerId:string,scope:PreparationScope){return read(this.db,ownerId,PreparationScopeSchema.parse(scope));}
 owner(ownerId:string,command:PreparationWrite){return this.write(ownerId,'owner',command);}
 automatic(ownerId:string,command:PreparationWrite){return this.write(ownerId,'automatic',command);}
 private async write(ownerId:string,origin:'owner'|'automatic',input:PreparationWrite):Promise<Result>{
  const command=PreparationWriteSchema.parse(input),{scope,requestId,selection}=command;
  const envelope=JSON.stringify({origin,command});
  const write=async(tx:Db):Promise<Result>=>{
   const actor=this.actorLock==='restricted'
    ?(await sql`SELECT 1 WHERE preparation_authority.lock_active_owner(${ownerId}::uuid)`.execute(tx)).rows[0]
    :(await sql`SELECT id FROM public.app_users WHERE id=${ownerId}::uuid AND is_active AND account_role='owner' FOR SHARE`.execute(tx)).rows[0];
   if(!actor)throw new PreparationAuthorityError('owner_unavailable');
   // Same order for all writers. Request lock also protects reuse across different scopes.
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`preparation-request:${ownerId}:${requestId}`},0))`.execute(tx);
   const previous=(await sql<{same:boolean;outcome:Result['status'];revision:number;tournament_id:string;provider_team_id:string}>`
    SELECT command=${envelope}::jsonb AS same,outcome,revision,tournament_id::text,provider_team_id::text
    FROM preparation_authority.requests WHERE owner_id=${ownerId}::uuid AND request_id=${requestId}::uuid`.execute(tx)).rows[0];
   if(previous){
    if(!previous.same)throw new PreparationAuthorityError('request_conflict');
    const decision=await read(tx,ownerId,scope,previous.revision);
    if(!decision)throw Error('preparation_receipt_missing');
    return {status:previous.outcome,decision};
   }
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`preparation-scope:${ownerId}:${scope.tournamentId}:${scope.providerTeamId}`},0))`.execute(tx);
   const current=await read(tx,ownerId,scope);
   if((current?.revision??0)!==command.expectedRevision)throw new PreparationAuthorityError('revision_conflict');
   if(origin==='automatic'&&current&&selection.source.fetchedAt<current.selection.source.fetchedAt)
    throw new PreparationAuthorityError('stale_source');
   const clock=(await sql<{future:boolean}>`SELECT ${selection.source.fetchedAt}::timestamptz>clock_timestamp() AS future`.execute(tx)).rows[0]!;
   if(clock.future)throw new PreparationAuthorityError('future_source');
   const equal=current&&JSON.stringify(current.selection)===JSON.stringify(selection);
   // A refreshed source may endorse the same owner-selected five without taking
   // authorship or rewriting the original owner evidence and confirmation time.
   const retainedOwner=current?.origin==='owner'&&origin==='automatic'&&
    JSON.stringify(current.selection.players)===JSON.stringify(selection.players);
   const unchanged=equal&&current.origin===origin||retainedOwner;
   if(!unchanged&&current?.origin==='owner'&&origin==='automatic')throw new PreparationAuthorityError('manual_protected');
   let decision=current;
   if(!unchanged){
    const row=(await sql<Row>`INSERT INTO preparation_authority.decisions(owner_id,tournament_id,provider_team_id,revision,origin,selection)
     VALUES(${ownerId}::uuid,${scope.tournamentId}::bigint,${scope.providerTeamId}::bigint,${command.expectedRevision+1},${origin},${JSON.stringify(selection)}::jsonb)
     RETURNING tournament_id::text,provider_team_id::text,revision,origin,selection,recorded_at`.execute(tx)).rows[0]!;
    decision=parsed(row);
    await sql`INSERT INTO preparation_authority.heads(owner_id,tournament_id,provider_team_id,revision)
     VALUES(${ownerId}::uuid,${scope.tournamentId}::bigint,${scope.providerTeamId}::bigint,${decision.revision})
     ON CONFLICT(owner_id,tournament_id,provider_team_id) DO UPDATE SET revision=EXCLUDED.revision`.execute(tx);
   }
   if(!decision)throw Error('preparation_decision_missing');
   const status=unchanged?'unchanged':'saved';
   await sql`INSERT INTO preparation_authority.requests(owner_id,request_id,tournament_id,provider_team_id,revision,command,outcome)
    VALUES(${ownerId}::uuid,${requestId}::uuid,${scope.tournamentId}::bigint,${scope.providerTeamId}::bigint,${decision.revision},${envelope}::jsonb,${status})`.execute(tx);
   return {status,decision};
  };
  return this.db.isTransaction?write(this.db):this.db.transaction().execute(write);
 }
}
