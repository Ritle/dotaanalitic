import {sql,isApplicationConnection,type Db} from '@dota/db';
import {withOperations} from '../lineup-sync/transport.js';
import {AccountFiveSchema,AccountFiveWriteSchema,AccountFiveRolesWriteSchema,type AccountFive,type AccountFiveWrite,type AccountFiveRolesWrite} from './account-five-contract.js';
export class AccountFiveConflict extends Error{}
type Scope={tournamentId:string;teamId:string};
type Row={revision:number;selection:unknown;recorded_at:Date};
function value(row:Row){
 const result=AccountFiveSchema.parse({...row.selection as object,revision:row.revision,recordedAt:row.recorded_at.toISOString()});
 if(result.roles?.some(r=>!result.players.some(p=>p.accountId===r.accountId)))throw Error('account_five_role_mismatch');
 return result;
}
export async function withAccountFiveAuthority<T>(local:Db,action:(db:Db)=>Promise<T>){
 // Isolated tests only. An operator must never save an authoritative choice to a local fallback.
 if(process.env.VITEST||process.env.NODE_ENV==='test')return action(local);
 // Schedule collection may use a sync/service login, which must not write owner decisions.
 const operator=isApplicationConnection(local)?process.env.RESEARCH_DATABASE_URL:undefined;
 if(operator)return withOperations(operator,process.env.LINEUP_SYNC_SSH_DIR,action);
 throw Error('account_five_authority_not_configured');
}
export async function replayAccountFive(db:Db,scope:Scope,input:AccountFiveWrite|AccountFiveRolesWrite){
 const prior=(await sql<Row&{same:boolean}>`SELECT revision,selection,recorded_at,
  request=${JSON.stringify(input)}::jsonb AND tournament_id=${scope.tournamentId}::bigint AND provider_team_id=${scope.teamId}::bigint AS same
  FROM preparation_authority.account_five_selections WHERE request_id=${input.requestId}::uuid`.execute(db)).rows[0];
 if(prior&&!prior.same)throw new AccountFiveConflict();
 return prior?value(prior):null;
}
export async function readAccountFive(db:Db,scope:Scope){
 const row=(await sql<Row>`SELECT revision,selection,recorded_at FROM preparation_authority.account_five_selections
  WHERE tournament_id=${scope.tournamentId}::bigint AND provider_team_id=${scope.teamId}::bigint ORDER BY revision DESC LIMIT 1`.execute(db)).rows[0];
 return row?value(row):null;
}
export async function saveAccountFive(db:Db,scope:Scope,input:AccountFiveWrite,selection:Omit<AccountFive,'revision'|'recordedAt'>){
 input=AccountFiveWriteSchema.parse(input);
 const snapshot=AccountFiveSchema.omit({revision:true,recordedAt:true}).parse(selection);
 if(snapshot.roles)throw new AccountFiveConflict(); // Roles have their own explicit owner write.
 if(snapshot.tournamentId!==scope.tournamentId||snapshot.providerTeamId!==scope.teamId||snapshot.rosterSha256!==input.rosterSha256||
  snapshot.map.id!==input.mapId||snapshot.map.side!==input.side||snapshot.map.sha256!==input.mapSha256)throw new AccountFiveConflict();
 return db.transaction().execute(async tx=>{
  await sql`SET LOCAL lock_timeout='10s'`.execute(tx);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'account-five-request:'+input.requestId},0))`.execute(tx);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'account-five:'+scope.tournamentId+':'+scope.teamId},0))`.execute(tx);
  const prior=await replayAccountFive(tx,scope,input);
  if(prior)return prior;
  const head=await readAccountFive(tx,scope);
  if((head?.revision??0)!==input.expectedRevision)throw new AccountFiveConflict();
  const samePlayers=head&&head.players.every(p=>snapshot.players.some(v=>v.accountId===p.accountId));
  const stored=samePlayers&&head.roles?{...snapshot,roles:head.roles}:snapshot;
  const row=(await sql<Row>`INSERT INTO preparation_authority.account_five_selections
   (tournament_id,provider_team_id,revision,request_id,request,selection)
   VALUES(${scope.tournamentId}::bigint,${scope.teamId}::bigint,${input.expectedRevision+1},${input.requestId}::uuid,
    ${JSON.stringify(input)}::jsonb,${JSON.stringify(stored)}::jsonb) RETURNING revision,selection,recorded_at`.execute(tx)).rows[0]!;
  return value(row);
 });
}
export async function saveAccountFiveRoles(db:Db,scope:Scope,input:AccountFiveRolesWrite){
 input=AccountFiveRolesWriteSchema.parse(input);
 return db.transaction().execute(async tx=>{
  await sql`SET LOCAL lock_timeout='10s'`.execute(tx);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'account-five-request:'+input.requestId},0))`.execute(tx);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'account-five:'+scope.tournamentId+':'+scope.teamId},0))`.execute(tx);
  const replay=await replayAccountFive(tx,scope,input);if(replay)return replay;
  const current=await readAccountFive(tx,scope);
  if(!current||current.revision!==input.expectedRevision||input.roles.some(r=>!current.players.some(p=>p.accountId===r.accountId)))throw new AccountFiveConflict();
  const {revision,recordedAt,...snapshot}=current;
  const row=(await sql<Row>`INSERT INTO preparation_authority.account_five_selections
   (tournament_id,provider_team_id,revision,request_id,request,selection)
   VALUES(${scope.tournamentId}::bigint,${scope.teamId}::bigint,${revision+1},${input.requestId}::uuid,
    ${JSON.stringify(input)}::jsonb,${JSON.stringify({...snapshot,roles:input.roles})}::jsonb) RETURNING revision,selection,recorded_at`.execute(tx)).rows[0]!;
  return value(row);
 });
}
