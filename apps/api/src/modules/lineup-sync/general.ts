import {z} from 'zod';
import {createHash} from 'node:crypto';
import {CatalogIdSchema,Steam32Schema,type RosterCatalogueBinding} from '@dota/contracts';
import {RosterCatalogueRepository,sql,type Db} from '@dota/db';
import {accountFiveReadiness} from '../upcoming/account-five-readiness.js';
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

  async pendingTeams(){
    return this.remote(async db=>{
      // A stage can lose entrants between snapshots. Exclude rows from earlier attempts.
      const {rows}=await sql<Record<string,unknown>>`SELECT s.stage::text AS "tournamentId",s.failure,s.attempted_at AS attempted,
        a.selection AS account_selection,a.revision AS account_revision,a.recorded_at AS account_recorded,
        snap.body AS source_body,snap.digest AS source_digest,snap.fetched_at AS source_fetched,snap.recorded_at AS source_recorded,
        statement_timestamp() AS checked_now,
        EXISTS(SELECT 1 FROM (
          SELECT DISTINCT ON(provider_team_id) provider_team_id,selection FROM preparation_authority.account_five_selections
          WHERE tournament_id=s.stage ORDER BY provider_team_id,revision DESC
        ) other CROSS JOIN LATERAL jsonb_array_elements(other.selection->'players') p
        WHERE other.provider_team_id<>w.provider_team_id AND p->>'accountId' IN
          (SELECT v->>'accountId' FROM jsonb_array_elements(a.selection->'players') v)) AS account_overlap,
        w.provider_team_id::text AS "providerTeamId",w.checked_at AS checked,w.reasons,
        w.status,coalesce(w.general_revision,0)<>coalesce(g.revision,0) AS changed,
        CASE WHEN to_jsonb(w)->>'stage_check_receipt_id'=w.receipt_id::text AND w.checked_at<=now() AND s.next_at>now()
          THEN to_jsonb(w)->>'stage_check_sha256' END AS "stageCheck"
        FROM preparation_authority.stage_scope s
        LEFT JOIN preparation_authority.worker_results w ON w.stage=s.stage AND w.checked_at>=s.attempted_at
        LEFT JOIN preparation_authority.current_general_lineups g ON g.provider_team_id=w.provider_team_id
        LEFT JOIN LATERAL (SELECT selection,revision,recorded_at FROM preparation_authority.account_five_selections
          WHERE tournament_id=s.stage AND provider_team_id=w.provider_team_id ORDER BY revision DESC LIMIT 1) a ON true
        LEFT JOIN preparation_authority.current_snapshots snap ON snap.cache_key='tournament:'||s.stage
        WHERE s.watch_until>now() ORDER BY s.stage,w.provider_team_id`.execute(db);
      return z.array(z.object({tournamentId:CatalogIdSchema,providerTeamId:CatalogIdSchema.nullable(),
        attempted:z.date().nullable(),failure:z.string().nullable(),checked:z.date().nullable(),
        status:z.enum(['review','ready','unavailable']).nullable(),reasons:z.array(z.string()).nullable(),
        stageCheck:z.string().regex(/^[0-9a-f]{64}$/).nullable(),changed:z.boolean()})).parse(rows.map(raw=>{
         if(raw.account_selection===null||!raw.providerTeamId)return raw;
         const state=accountFiveReadiness({tournamentId:String(raw.tournamentId),teamId:String(raw.providerTeamId)},
          {...raw.account_selection as object,revision:raw.account_revision,recordedAt:(raw.account_recorded as Date).toISOString()},
          raw.source_body===null?null:{body:String(raw.source_body),digest:String(raw.source_digest),
           fetchedAt:(raw.source_fetched as Date).toISOString(),recordedAt:(raw.source_recorded as Date).toISOString()},raw.checked_now as Date)!;
         return {...raw,failure:null,checked:new Date(state.checkedAt),changed:false,stageCheck:null,
          status:raw.account_overlap?'review':state.status,reasons:raw.account_overlap?['entrant_overlap']:state.reasons};
        }));
    }).catch(()=>{throw new GeneralError(false);});
  }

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

  async write(binding:Local,requestId:string,expected:number|undefined,roles?:LineupTemplateWrite['lineup'],replaceFive=false){
    if(expected===undefined||!binding.usable||binding.players.some(p=>p.identityStatus!=='verified'))
      throw new GeneralError(true);
    const players=binding.players.map(({accountId,providerPlayerId,playerId})=>{
      const role=roles?.find(p=>p.playerId===playerId)?.rolePos;
      if(roles&&!role)throw new GeneralError(true);
      return roles?{accountId,providerPlayerId,role}:{accountId,providerPlayerId};
    });
    try{
      return await this.remote(async db=>{
        const save=async(tx:Db,revision:number,id:string,action:string,rows:Pair[])=>
          (await sql<{revision:number}>`SELECT preparation_authority.save_general_lineup(
            ${binding.providerTeamId}::bigint,${revision}::int,${id}::uuid,
            ${action},${JSON.stringify(rows)}::jsonb) AS revision`.execute(tx)).rows[0]!.revision;
        if(!replaceFive||!roles)return save(db,expected,requestId,roles?'roles':'accounts',players);
        // Migration 108 requires an accounts revision before roles when replacing the five.
        // Both writes are invisible until commit and have stable, separate retry keys.
        const token=createHash('sha256').update('lineup-accounts:'+requestId).digest('hex').slice(0,32);
        return db.transaction().execute(async tx=>{
          const revision=expected===0?0:await save(tx,expected,token,'accounts',players.map(({providerPlayerId,accountId})=>({providerPlayerId,accountId})));
          const saved=await save(tx,revision,requestId,'roles',players);
          const current=await new GeneralLineups(fn=>fn(tx)).current(binding.providerTeamId);
          if(current?.revision!==saved||!current.lineup?.every(p=>players.some(v=>samePair(p,v)&&'role' in v&&p.role===v.role)))
            throw new Error('general_lineup_conflict');
          return saved;
        });
      });
    }catch(error){
      throw new GeneralError(error instanceof Error&&error.message==='general_lineup_conflict');
    }finally{this.pending=undefined;}
  }
}
