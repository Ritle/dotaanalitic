import {sql,RosterCatalogueRepository,type Db} from '@dota/db';
import {generalBinding,generalRoles,GeneralError,type GeneralLineups} from '../lineup-sync/general.js';
import {LineupTemplateSchema,LineupTemplateReportSchema,LineupTemplateWriteSchema,LineupTemplateScopeSchema,type LineupTemplateWrite,type LineupTemplateScope} from './lineup-templates-contract.js';
type Row={team_id:string;revision:number;owner_user_id:string;owner_login:string;lineup:unknown;confirmed_at:Date;request:unknown};
const record=(r:Row)=>LineupTemplateSchema.parse({teamId:r.team_id,revision:r.revision,lineup:r.lineup,
 ...((r.request as {scope?:unknown})?.scope?{scope:(r.request as {scope:unknown}).scope}:{}),confirmedBy:{id:r.owner_user_id,login:r.owner_login},confirmedAt:r.confirmed_at.toISOString()});
const scopeFilter=(scope?:LineupTemplateScope)=>scope?sql`request->'scope'=${JSON.stringify(LineupTemplateScopeSchema.parse(scope))}::jsonb`:sql`request->'scope' IS NULL`;
export class LineupTemplateError extends Error{constructor(readonly code:'not_found'|'conflict'|'forbidden'|'invalid'){super(code);}}
export class LineupTemplateRepository{
 constructor(private readonly db:Db,private readonly direct?:GeneralLineups){}
 async validBinding(owner:string,teamId:string,scope:LineupTemplateScope,playerIds:readonly string[]){
  const repo=new RosterCatalogueRepository(this.db);
  const binding=await repo.latest(owner,scope.providerTeamId,scope.tournamentId)??await repo.latest(owner,scope.providerTeamId);
  return !!binding&&binding.usable&&binding.teamId===teamId&&binding.revision===scope.bindingRevision&&
   playerIds.length===5&&new Set(playerIds).size===5&&binding.players.every(p=>p.identityStatus==='verified'&&playerIds.includes(p.playerId));
 }
 async current(teamId:string,scope?:LineupTemplateScope){
  const row=(await sql<Row>`SELECT * FROM owner_lineup_templates WHERE team_id=${teamId} AND ${scopeFilter(scope)} ORDER BY revision DESC LIMIT 1`.execute(this.db)).rows[0];
  if(!row)return null;
  const value=record(row);
  return scope&&!await this.validBinding(row.owner_user_id,teamId,scope,value.lineup.map(p=>p.playerId))?null:value;
 }
 async report(teamId:string,scope?:LineupTemplateScope){
  if(!(await sql`SELECT id FROM teams WHERE id=${teamId}`.execute(this.db)).rows.length)throw new LineupTemplateError('not_found');
  const rows=(await sql<Row>`SELECT * FROM owner_lineup_templates WHERE team_id=${teamId} AND ${scopeFilter(scope)} ORDER BY revision DESC LIMIT 21`.execute(this.db)).rows;
  const current=rows[0]?record(rows[0]):null;
  const valid=!scope||!current||await this.validBinding(rows[0]!.owner_user_id,teamId,scope,current.lineup.map(p=>p.playerId));
  const binding=this.direct?await generalBinding(this.db,teamId):null;
  const head=binding?await this.direct!.current(binding.providerTeamId,true):undefined;
  const shared=binding?{revision:head?.revision??0,roles:generalRoles(binding,head)}:undefined;
  return LineupTemplateReportSchema.parse({teamId,current:valid?current:null,shared,
   ...(scope?{general:shared?null:await this.current(teamId)}:{}),history:rows.slice(0,20).map(record),hasMore:rows.length>20});
 }
 async save(actorId:string,teamId:string,input:LineupTemplateWrite){
  input=LineupTemplateWriteSchema.parse(input);
  const write=async(tx:Db)=>{
   // Lock the actor as well as the shared team: a concurrent demotion cannot race the write.
   const actor=(await sql<{login:string;account_role:string;is_active:boolean}>`SELECT login,account_role,is_active FROM app_users WHERE id=${actorId}::uuid FOR SHARE`.execute(tx)).rows[0];
   if(!actor?.is_active||actor.account_role!=='owner')throw new LineupTemplateError('forbidden');
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lineup-template-request:'+input.requestId},0))`.execute(tx);
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lineup-template-team:'+teamId},0))`.execute(tx);
   const replay=(await sql<Row>`SELECT * FROM owner_lineup_templates WHERE request_id=${input.requestId}::uuid`.execute(tx)).rows[0];
   if(replay){if(replay.team_id!==teamId||JSON.stringify(LineupTemplateWriteSchema.parse(replay.request))!==JSON.stringify(input))throw new LineupTemplateError('conflict');return record(replay);}
   if(!(await sql`SELECT id FROM teams WHERE id=${teamId}`.execute(tx)).rows.length)throw new LineupTemplateError('not_found');
   const ids=input.lineup.map(p=>p.playerId);
   if((await sql`SELECT id FROM players WHERE id IN (${sql.join(ids)})`.execute(tx)).rows.length!==5)throw new LineupTemplateError('invalid');
   if(input.scope){
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`catalogue-binding:${actorId}:${input.scope.providerTeamId}`},0))`.execute(tx);
    const repo=new RosterCatalogueRepository(tx);
    const binding=await repo.latest(actorId,input.scope.providerTeamId,input.scope.tournamentId)??await repo.latest(actorId,input.scope.providerTeamId);
    if(binding)for(const p of [...binding.players].sort((a,b)=>a.providerPlayerId.localeCompare(b.providerPlayerId)))
     await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`player-link:${actorId}:${p.providerPlayerId}`},0))`.execute(tx);
    if(!await new LineupTemplateRepository(tx).validBinding(actorId,teamId,input.scope,ids))throw new LineupTemplateError('conflict');
   }
   const old=(await sql<{revision:number}>`SELECT revision FROM owner_lineup_templates WHERE team_id=${teamId} AND ${scopeFilter(input.scope)} ORDER BY revision DESC LIMIT 1`.execute(tx)).rows[0];
   if((old?.revision??0)!==input.expectedRevision)throw new LineupTemplateError('conflict');
   const latest=(await sql<{revision:number}>`SELECT revision FROM owner_lineup_templates WHERE team_id=${teamId} ORDER BY revision DESC LIMIT 1`.execute(tx)).rows[0];
   const revision=(latest?.revision??0)+1;
   const row=(await sql<Row>`INSERT INTO owner_lineup_templates(team_id,revision,owner_user_id,owner_login,request_id,lineup,request)
    VALUES(${teamId},${revision},${actorId}::uuid,${actor.login},${input.requestId}::uuid,${JSON.stringify(input.lineup)}::jsonb,${JSON.stringify(input)}::jsonb) RETURNING *`.execute(tx)).rows[0]!;
   if(this.direct&&!input.scope){
    const binding=await generalBinding(tx,teamId);
    if(binding)await this.direct.write(binding,input.requestId,input.sharedRevision,input.lineup);
    else if(input.sharedRevision!==undefined)throw new GeneralError(true);
   }
   return record(row);
  };
  return this.db.isTransaction?write(this.db):this.db.transaction().execute(write);
 }
}
