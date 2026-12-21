import {z} from 'zod';
import {CatalogIdSchema as id,Steam32Schema} from '@dota/contracts';
import {RosterCatalogueRepository,RoleProfileRepository,sql,type Db} from '@dota/db';
import {TemplateLineupSchema} from '../catalog/lineup-templates-contract.js';

export const originSchema=z.string().regex(/^pc[1-9][0-9]{0,8}$/);
const instant=z.iso.datetime({precision:3}), revision=z.number().int().positive();
const account=z.object({accountId:Steam32Schema,providerPlayerId:id}).strict();
const player=z.object({role:z.number().int().min(1).max(5),...account.shape}).strict();
const distinct=(ps:z.infer<typeof account>[])=>new Set(ps.map(p=>p.accountId)).size===5 &&
  new Set(ps.map(p=>p.providerPlayerId)).size===5;
const key=z.object({tournamentId:id.optional(),providerTeamId:id}).strict();
const binding=key.extend({bindingRevision:revision,boundAt:instant,rosterSha256:z.string().regex(/^[a-f0-9]{64}$/)});
export const complete=binding.extend({roleRevision:revision,rolesConfirmedAt:instant,
  players:z.array(player).length(5).refine(ps=>distinct(ps)&&ps.every((p,i)=>p.role===i+1))});
export const pending=binding.extend({players:z.array(account).length(5).refine(distinct)});
const separateRoles=z.object({roleRevision:revision,rolesConfirmedAt:instant,
  accountsInRoleOrder:z.array(Steam32Schema).length(5).refine(ids=>new Set(ids).size===5)}).strict();
const selection=key.extend({bindingRevision:revision,boundAt:instant,roleRevision:revision.nullable(),
  pendingAccounts:pending.nullable(),separateRoles:separateRoles.nullable()});
export type Complete=z.infer<typeof complete>;
export type Pending=z.infer<typeof pending>;
type Bound={
  teamId:string;providerTeamId:string;tournamentId?:string;bindingRevision:number;roleRevision:number;
  boundAt:string;lineup:Complete|null;accounts:Pending|null;separateRoles:z.infer<typeof separateRoles>|null;
};
type Standalone={teamId:string;openDotaTeamId:string;roleRevision:number;separateRoles:z.infer<typeof separateRoles>|null};
export type Item=Bound|Standalone;
export const keyOf=(r:z.infer<typeof key>)=>(r.tournamentId??'global')+':'+r.providerTeamId;
export const unavailableKey=z.union([id,key.required()]);
export const reportSchema=z.object({
  format:z.enum(['shared-confirmed-lineups-v1','shared-confirmed-lineups-v2']),
  origin:originSchema,lineups:z.array(complete),unavailable:z.array(unavailableKey)
}).strict().refine(r=>{
  const keys=[...r.lineups,...r.unavailable.map(k=>typeof k==='string'?{providerTeamId:k}:k)];
  return keys.every(k=>('tournamentId' in k)===r.format.endsWith('v2'))&&new Set(keys.map(keyOf)).size===keys.length;
});
export const accountsSchema=z.object({format:z.literal('shared-lineup-selections-v1'),origin:originSchema,
  selections:z.array(selection),ownerTemplates:z.array(z.object({openDotaTeamId:id,roleRevision:revision,
    roles:separateRoles.nullable()}).strict()).optional()}).strict();
export type Report=z.infer<typeof reportSchema>|z.infer<typeof accountsSchema>;

export function reports(origin:string,all:Item[]):Report[]{
  const items=all.filter((i):i is Bound=>'providerTeamId' in i);
  const standalone=all.filter((i):i is Standalone=>'openDotaTeamId' in i);
  const result:Report[]=[];
  for(const scoped of [false,true]){
    const rows=items.filter(i=>!!i.tournamentId===scoped);
    if(!rows.length)continue;
    result.push(reportSchema.parse({format:scoped?'shared-confirmed-lineups-v2':'shared-confirmed-lineups-v1',
      origin,lineups:rows.flatMap(i=>i.lineup?[i.lineup]:[]),unavailable:rows.filter(i=>!i.lineup)
        .map(i=>i.tournamentId?{tournamentId:i.tournamentId,providerTeamId:i.providerTeamId}:i.providerTeamId)}));
  }
  if(all.length)result.push(accountsSchema.parse({format:'shared-lineup-selections-v1',origin,
    ...(standalone.length?{ownerTemplates:standalone.map(i=>({openDotaTeamId:i.openDotaTeamId,
      roleRevision:i.roleRevision,roles:i.separateRoles}))}:{}),
    selections:items.map(i=>({...(i.tournamentId?{tournamentId:i.tournamentId}:{}),providerTeamId:i.providerTeamId,
      bindingRevision:i.bindingRevision,boundAt:i.boundAt,roleRevision:i.roleRevision||null,
      pendingAccounts:i.accounts,separateRoles:i.separateRoles}))}));
  return result;
}

// These tables are append-only. A new committed row also survives a disconnected client or process exit.
export async function version(db:Db){
  const row=(await sql<{v:string}>`SELECT concat_ws(':',
    (SELECT count(*) FROM expected_roster_catalogue_bindings),
    (SELECT count(*) FROM owner_lineup_templates),
    (SELECT count(*) FROM provider_player_links),(SELECT revision FROM identity_registry_state WHERE singleton)) AS v`.execute(db)).rows[0]!;
  return row.v;
}

export async function collect(db:Db):Promise<Item[]>{
  const read=async(tx:Db):Promise<Item[]>=>{
    const owners=(await sql<{id:string}>`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx)).rows;
    if(owners.length!==1)throw new Error('owner_unavailable');
    const owner=owners[0]!.id,repo=new RosterCatalogueRepository(tx);
    const keys=(await sql<{team:string;stage:string|null}>`SELECT DISTINCT provider_team_id::text AS team,
      binding#>>'{source,tournamentId}' AS stage FROM expected_roster_catalogue_bindings
      WHERE owner_user_id=${owner}::uuid
      UNION SELECT request#>>'{scope,providerTeamId}',request#>>'{scope,tournamentId}' FROM owner_lineup_templates
      WHERE owner_user_id=${owner}::uuid AND request->'scope' IS NOT NULL ORDER BY 1,2`.execute(tx)).rows;
    const items:Item[]=[];
    async function ownerRoles(t:{lineup:unknown;revision:number;confirmed_at:Date}){
      const roles=TemplateLineupSchema.parse(t.lineup).sort((a,b)=>a.rolePos-b.rolePos);
      const people=await new RoleProfileRepository(tx).identities(roles.map(r=>r.playerId));
      if(people.length!==5||!people.every(p=>p.identityStatus==='verified'&&p.accountIds.length===1))return null;
      return separateRoles.parse({roleRevision:t.revision,rolesConfirmedAt:t.confirmed_at.toISOString(),
        accountsInRoleOrder:roles.map(r=>people.find(p=>p.playerId===r.playerId)?.accountIds[0])});
    }
    for(const {team,stage} of keys){
      const b=await repo.latestSelection(owner,team,stage??undefined)??(stage?await repo.latestSelection(owner,team):null);
      if(!b||b.providerTeamId!==team||b.source.tournamentId&&b.source.tournamentId!==stage)throw new Error('binding_changed');
      const scope={tournamentId:stage,providerTeamId:team,bindingRevision:b.revision};
      const filter=stage?sql`request->'scope'=${JSON.stringify(scope)}::jsonb`:sql`request->'scope' IS NULL`;
      const t=(await sql<{revision:number;lineup:unknown;confirmed_at:Date}>`
        SELECT revision,lineup,confirmed_at FROM owner_lineup_templates WHERE team_id=${b.teamId}::bigint
          AND owner_user_id=${owner}::uuid AND ${filter} ORDER BY revision DESC LIMIT 1`.execute(tx)).rows[0];
      const base={...(stage?{tournamentId:stage}:{}),providerTeamId:team,bindingRevision:b.revision,
        boundAt:b.recordedAt,rosterSha256:b.source.rosterSha256};
      const item:Item={...base,teamId:b.teamId,roleRevision:t?.revision??0,lineup:null,accounts:null,separateRoles:null};
      const roles=t?TemplateLineupSchema.parse(t.lineup).sort((a,b)=>a.rolePos-b.rolePos):[];
      if(b.usable&&b.players.every(p=>p.identityStatus==='verified')){
        const players=roles.flatMap(role=>{
          const p=b.players.find(p=>p.playerId===role.playerId);
          return p?[{role:role.rolePos,accountId:p.accountId,providerPlayerId:p.providerPlayerId}]:[];
        });
        if(t&&players.length===5)item.lineup=complete.parse({...base,roleRevision:t.revision,rolesConfirmedAt:t.confirmed_at.toISOString(),players});
        else item.accounts=pending.parse({...base,players:b.players.map(({accountId,providerPlayerId})=>({accountId,providerPlayerId}))});
      }
      // A general owner template can describe a different five. Never attach these roles to the registration.
      if(!stage&&t&&item.accounts)item.separateRoles=await ownerRoles(t);
      items.push(item);
    }
    // A user may assign roles in the scenario editor before choosing a PandaScore registration.
    const standalone=(await sql<{team_id:string;opendota_team_id:string;lineup:unknown;revision:number;confirmed_at:Date}>`
      SELECT DISTINCT ON(t.team_id) t.team_id,o.opendota_team_id,t.lineup,t.revision,t.confirmed_at
      FROM owner_lineup_templates t JOIN teams o ON o.id=t.team_id
      WHERE t.owner_user_id=${owner}::uuid AND t.request->'scope' IS NULL AND o.opendota_team_id>0
      ORDER BY t.team_id,t.revision DESC`.execute(tx)).rows;
    for(const t of standalone){
      if(items.some(i=>'providerTeamId' in i&&!i.tournamentId&&i.teamId===t.team_id))continue;
      items.push({teamId:t.team_id,openDotaTeamId:t.opendota_team_id,roleRevision:t.revision,separateRoles:await ownerRoles(t)});
    }
    return items;
  };
  if(db.isTransaction)return read(db);
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    return read(tx);
  });
}
