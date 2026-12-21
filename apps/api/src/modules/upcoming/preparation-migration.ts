import {createHash} from 'node:crypto';
import {z} from 'zod';
import {PreparationScopeSchema,PreparationDecisionSchema,type PreparationScope} from '@dota/contracts';
import {sql,canonicalContextJson,type Db} from '@dota/db';
import {collect,type Item} from '../lineup-sync/snapshot.js';

const digest=(v:unknown)=>createHash('sha256').update(canonicalContextJson(v)).digest('hex');
const key=(s:PreparationScope)=>s.tournamentId+':'+s.providerTeamId;
type Decision=z.infer<typeof PreparationDecisionSchema>;
type Proof={table:'binding'|'roles';id:string;revision:number;recordedAt:string;body:unknown;request:unknown};
type Inventory={format:'preparation-migration-inventory-v1';database:string;ownerId:string;capturedAt:string;
 schema:'absent'|'partial'|'installed';items:Item[];proofs:Proof[];decisions:Decision[];stateSha256:string};

/** Inspect permissions without reading protected data or proposing broad grants. */
export async function preparationMigrationAccess(db:Db){
 const required:Record<string,string[]>={
  app_users:['id','is_active','account_role'],teams:['id','opendota_team_id'],
  expected_roster_catalogue_bindings:['id','owner_user_id','provider_team_id','team_id','revision','binding','request','recorded_at'],
  owner_lineup_templates:['id','owner_user_id','team_id','revision','lineup','request','confirmed_at'],
  provider_player_links:['id','owner_user_id','external_player_id','player_id','account_id'],
  player_account_evidence:['id','player_id','provider','external_account_id','link_status','event_at','known_at','fetched_at','evidence_ref','source'],
  player_external_accounts:['id','player_id','provider','external_account_id','link_status','observed_at','evidence_ref','verified_at'],
 };
 return db.transaction().execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  const missing:{table:string;columns:string[]}[]=[];
  for(const [table,columns] of Object.entries(required)){
   const rows=(await sql<{name:string;allowed:boolean}>`SELECT requested.name,
    coalesce(has_schema_privilege(n.oid,'USAGE') AND has_column_privilege(c.oid,a.attnum,'SELECT'),false) AS allowed
    FROM unnest(${columns}::text[]) requested(name)
    LEFT JOIN pg_namespace n ON n.nspname='public'
    LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=${table}
    LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname=requested.name AND NOT a.attisdropped`.execute(tx)).rows;
   const denied=rows.filter(r=>!r.allowed).map(r=>r.name);if(denied.length)missing.push({table:'public.'+table,columns:denied});
  }
  const meta=(await sql<{database:string;role:string}>`SELECT current_database() AS database,current_user AS role`.execute(tx)).rows[0]!;
  return {...meta,readable:missing.length===0,missing};
 });
}

/** Local trusted DB read only. Explicit owner UUID is checked, never inferred across machines. */
export async function capturePreparationMigration(db:Db,expectedOwner:string):Promise<Inventory>{
 const ownerId=z.uuid().parse(expectedOwner);
 return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  await sql`SET LOCAL statement_timeout='30s'`.execute(tx);
  const owners=(await sql<{id:string}>`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
  if(owners.length!==1||owners[0]!.id!==ownerId)throw Error('migration_owner_mismatch');
  const meta=(await sql<{database:string;at:Date}>`SELECT current_database() AS database,clock_timestamp() AS at`.execute(tx)).rows[0]!;
  const items=await collect(tx),proofs:Proof[]=[];
  if(items.length>2000)throw Error('migration_inventory_limit');
  const seen=new Set<string>();
  for(const item of items){
   if('providerTeamId' in item){
    const b=(await sql<{id:string;recorded_at:Date;binding:unknown;request:unknown}>`SELECT id::text,recorded_at,binding,request
     FROM expected_roster_catalogue_bindings WHERE owner_user_id=${ownerId}::uuid
     AND provider_team_id=${item.providerTeamId} AND revision=${item.bindingRevision}`.execute(tx)).rows;
    if(b.length!==1)throw Error('migration_binding_missing');
    const row=b[0]!;
    if(!seen.has('b'+row.id)){proofs.push({table:'binding',id:row.id,revision:item.bindingRevision,recordedAt:row.recorded_at.toISOString(),body:row.binding,request:row.request});seen.add('b'+row.id);}
   }
   if(item.roleRevision){
    const rows=(await sql<{id:string;confirmed_at:Date;lineup:unknown;request:unknown}>`SELECT id::text,confirmed_at,lineup,request
     FROM owner_lineup_templates WHERE owner_user_id=${ownerId}::uuid AND team_id=${item.teamId}::bigint AND revision=${item.roleRevision}`.execute(tx)).rows;
    if(rows.length!==1)throw Error('migration_roles_missing');
    const row=rows[0]!;
    if(!seen.has('r'+row.id)){proofs.push({table:'roles',id:row.id,revision:item.roleRevision,recordedAt:row.confirmed_at.toISOString(),body:row.lineup,request:row.request});seen.add('r'+row.id);}
   }
  }
  if(proofs.some(p=>p.recordedAt>meta.at.toISOString()))throw Error('migration_future_confirmation');
  const tables=(await sql<{present:boolean}>`SELECT to_regclass('preparation_authority.'||name) IS NOT NULL AS present
   FROM unnest(ARRAY['decisions','heads','requests','validation_receipts']) name`.execute(tx)).rows;
  const schema:Inventory['schema']=tables.every(t=>t.present)?'installed':tables.some(t=>t.present)?'partial':'absent';
  const decisions:Decision[]=[];
  if(schema==='installed'){
   const rows=(await sql<{tournament_id:string;provider_team_id:string;revision:number;origin:string;selection:unknown;recorded_at:Date}>`
    SELECT d.tournament_id::text,d.provider_team_id::text,d.revision,d.origin,d.selection,d.recorded_at
    FROM preparation_authority.heads h JOIN preparation_authority.decisions d USING(owner_id,tournament_id,provider_team_id,revision)
    WHERE h.owner_id=${ownerId}::uuid ORDER BY d.tournament_id,d.provider_team_id`.execute(tx)).rows;
   for(const r of rows)decisions.push(PreparationDecisionSchema.parse({scope:{tournamentId:r.tournament_id,providerTeamId:r.provider_team_id},
    revision:r.revision,origin:r.origin,selection:r.selection,recordedAt:r.recorded_at.toISOString()}));
  }
  const state={format:'preparation-migration-inventory-v1' as const,database:meta.database,ownerId,schema,items,proofs,decisions};
  return {...state,capturedAt:meta.at.toISOString(),stateSha256:digest(state)};
 });
}

function verified(i:Inventory){
 const {capturedAt,stateSha256,...state}=i;
 z.iso.datetime({precision:3}).parse(capturedAt);
 if(digest(state)!==stateSha256)throw Error('migration_inventory_changed');
}
const forScope=(i:Inventory,s:PreparationScope)=>i.items.find(r=>'providerTeamId' in r&&r.providerTeamId===s.providerTeamId&&r.tournamentId===s.tournamentId)
 ??i.items.find(r=>'providerTeamId' in r&&r.providerTeamId===s.providerTeamId&&!r.tournamentId);
function selection(item:Item|undefined){
 return item&&'lineup' in item&&item.lineup?item.lineup.players.map(p=>({providerPlayerId:p.providerPlayerId,accountId:p.accountId,rolePos:p.role}))
  .sort((a,b)=>BigInt(a.providerPlayerId)<BigInt(b.providerPlayerId)?-1:1):null;
}
/** Diagnostic comparison only; never returns an executable command or fresh confirmation. */
export function planPreparationMigration(source:Inventory,target:Inventory,input:PreparationScope[]){
 verified(source);verified(target);
 const scopes=z.array(PreparationScopeSchema).min(1).max(2000).parse(input).sort((a,b)=>key(a).localeCompare(key(b)));
 if(new Set(scopes.map(key)).size!==scopes.length)throw Error('migration_duplicate_scope');
 const entries=scopes.map(scope=>{
  const from=forScope(source,scope),to=forScope(target,scope),players=selection(from),targetPlayers=selection(to);
  const current=target.decisions.find(d=>key(d.scope)===key(scope))??null;
  const sourceScope=from&&'providerTeamId' in from?(from.tournamentId?'tournament':'global_template'):null;
  const sameLegacy=targetPlayers&&players?canonicalContextJson(targetPlayers)===canonicalContextJson(players):false;
  const sameAuthority=current&&players?canonicalContextJson(current.selection.players)===canonicalContextJson(players):false;
  const action=!from?'source_missing':!players?'source_incomplete':current?
   (sameAuthority?(current.origin==='owner'?'retain_owner':'owner_provenance_needed'):'authority_conflict_review'):
   (to&&!sameLegacy?'prefer_pc1_review':'seed_owner_candidate');
  return {scope,action,preferredOrigin:'pc1' as const,sourceScope,source:from??null,target:to??null,players,
   current,expectedRevision:current?.revision??0,requiresFreshSourceCheck:true};
 });
 return {format:'preparation-migration-plan-v1',dryRun:true,executable:false,
  mapping:{sourceOrigin:'pc1',sourceOwnerId:source.ownerId,targetOwnerId:target.ownerId},source,target,entries,
  preservedOutsideAuthority:{sourceGlobal:source.items.filter(r=>'providerTeamId' in r&&!r.tournamentId),
   sourceStandalone:source.items.filter(r=>!('providerTeamId' in r)),
   sourceScopedNotRequested:source.items.filter(r=>'providerTeamId' in r&&r.tournamentId&&!scopes.some(s=>s.tournamentId===r.tournamentId&&s.providerTeamId===r.providerTeamId)),
   targetOnly:target.items.filter(r=>!source.items.some(s=>'providerTeamId' in r&&'providerTeamId' in s?
    r.providerTeamId===s.providerTeamId&&r.tournamentId===s.tournamentId:!('providerTeamId' in r)&&!('providerTeamId' in s)&&r.openDotaTeamId===s.openDotaTeamId))},
  blockers:[...(target.schema!=='installed'?['target_authority_schema_'+target.schema]:[]),
   'owner_mapping_requires_cutover_review','backup_restore_and_writer_rights_required','revalidate_both_snapshots_before_apply'],
 };
}
