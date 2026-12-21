import {z} from 'zod';
import {CatalogIdSchema,Steam32Schema,type RosterCatalogueBinding} from '@dota/contracts';
import {RosterCatalogueRepository,sql,type Db} from '@dota/db';
import type {LineupTemplateWrite} from '../catalog/lineup-templates-contract.js';

const pair=z.object({providerPlayerId:CatalogIdSchema,accountId:Steam32Schema}).strict();
const row=z.object({
  provider_team_id:CatalogIdSchema,revision:z.number().int().positive(),
  accounts:z.array(pair).length(5),
  lineup:z.array(pair.extend({role:z.number().int().min(1).max(5)})).length(5).nullable(),
  roles_confirmed_at:z.date().nullable()
}).refine(r=>new Set(r.accounts.map(p=>p.providerPlayerId)).size===5&&
  new Set(r.accounts.map(p=>p.accountId)).size===5&&
  (r.lineup===null?r.roles_confirmed_at===null:r.roles_confirmed_at!==null&&
    r.lineup.every((p,i)=>p.role===i+1&&r.accounts.some(a=>samePair(a,p)))&&
    new Set(r.lineup.map(p=>p.accountId)).size===5));

type Pair=z.infer<typeof pair>;
type General=z.infer<typeof row>;
type Local=Pick<RosterCatalogueBinding,'usable'|'providerTeamId'>&{
  players:Pick<RosterCatalogueBinding['players'][number],'accountId'|'providerPlayerId'|'playerId'|'identityStatus'>[];
};
type Remote=<T>(fn:(db:Db)=>Promise<T>)=>Promise<T>;
const samePair=(a:Pair,b:Pair)=>a.accountId===b.accountId&&a.providerPlayerId===b.providerPlayerId;
export const matchesGeneral=(players:Pair[],general:General)=>players.length===5&&
  general.accounts.every(a=>players.some(p=>samePair(a,p)));

export class GeneralError extends Error{
  constructor(readonly conflict:boolean){super(conflict?'general_lineup_conflict':'general_lineup_unavailable');}
}

export function generalRoles(binding:Local,head?:General){
  if(!head?.lineup||!head.roles_confirmed_at||head.roles_confirmed_at.getTime()>Date.now()||
    !binding.usable||binding.providerTeamId!==head.provider_team_id||!matchesGeneral(binding.players,head)||
    binding.players.some(p=>p.identityStatus!=='verified'))return null;
  const lineup=head.lineup.map(p=>({
    playerId:binding.players.find(b=>samePair(b,p))!.playerId,rolePos:p.role
  }));
  return {lineup,confirmedAt:head.roles_confirmed_at.toISOString()};
}

// Resolve through the latest local binding. Never send local team/player keys to another PC.
export async function generalBinding(db:Db,teamId:string){
  const {rows}=await sql<{owner_user_id:string;provider_team_id:string}>`
    SELECT owner_user_id,provider_team_id FROM (
      SELECT DISTINCT ON (provider_team_id) owner_user_id,provider_team_id,team_id
      FROM expected_roster_catalogue_bindings b JOIN app_users u ON u.id=b.owner_user_id
      WHERE u.is_active AND u.account_role='owner' AND binding#>>'{source,tournamentId}' IS NULL
      ORDER BY provider_team_id,revision DESC
    ) latest WHERE team_id=${teamId}::bigint`.execute(db);
  if(rows.length>1)throw new GeneralError(true);
  const match=rows[0];
  return match?new RosterCatalogueRepository(db).latestSelection(match.owner_user_id,match.provider_team_id):null;
}

export class GeneralLineups{
  private pending?:Promise<General[]>;
  private expires=0;
  constructor(private readonly remote:Remote){}

  async current(team:string,fresh=false){
    // Share a single tunnel across concurrent team cards. Editors can bypass the short page cache.
    if(!this.pending||Date.now()>=this.expires||fresh&&this.expires!==Infinity){
      this.expires=Infinity;
      const read=this.remote(async db=>{
        const result=await sql`SELECT provider_team_id,revision,accounts,lineup,roles_confirmed_at
          FROM preparation_authority.current_general_lineups`.execute(db);
        return z.array(row).parse(result.rows);
      }).catch(()=>{throw new GeneralError(false);}).finally(()=>{
        if(this.pending===read)this.expires=Date.now()+5000;
      });
      this.pending=read;
    }
    return (await this.pending).find(r=>r.provider_team_id===team);
  }

  async write(binding:Local,requestId:string,expected:number|undefined,roles?:LineupTemplateWrite['lineup']){
    if(expected===undefined||!binding.usable||binding.players.some(p=>p.identityStatus!=='verified'))
      throw new GeneralError(true);
    const players=binding.players.map(({accountId,providerPlayerId,playerId})=>{
      const role=roles?.find(p=>p.playerId===playerId)?.rolePos;
      if(roles&&!role)throw new GeneralError(true);
      return roles?{accountId,providerPlayerId,role}:{accountId,providerPlayerId};
    });
    try{
      return await this.remote(async db=>{
        const result=await sql<{revision:number}>`SELECT preparation_authority.save_general_lineup(
          ${binding.providerTeamId}::bigint,${expected}::int,${requestId}::uuid,
          ${roles?'roles':'accounts'},${JSON.stringify(players)}::jsonb) AS revision`.execute(db);
        return result.rows[0]!.revision;
      });
    }catch(error){
      throw new GeneralError(error instanceof Error&&error.message==='general_lineup_conflict');
    }finally{this.pending=undefined;}
  }
}
