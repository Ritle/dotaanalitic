import {RoleProfileRepository,sql,type Db} from '@dota/db';
import type {RoleProfilesReport,RosterCatalogueBinding} from '@dota/contracts';
import {AutomaticLineupSchema,TemplateLineupSchema,templateMatchesPlayers} from './lineup-templates-contract.js';
import {LineupTemplateRepository} from './lineup-templates-repository.js';
import type {RoleProfileService} from './role-profile-service.js';

const POLICY='exact-five-pro-roles-v1';
const MAX_MAP_AGE_MS=30*86400000;
const sortedPlayers=(binding:RosterCatalogueBinding)=>[...binding.players].sort((a,b)=>a.playerId.localeCompare(b.playerId));
type Row={team_id:string;account_ids:string[];lineup:unknown;map_count:number;recorded_at:Date;expires_at:Date};
const format=(row:Row)=>AutomaticLineupSchema.parse({teamId:row.team_id,lineup:row.lineup,source:'pro_maps',mapCount:row.map_count,
 recordedAt:row.recorded_at.toISOString(),expiresAt:row.expires_at.toISOString()});
const columns=sql`team_id,account_ids,lineup,jsonb_array_length(evidence) AS map_count,recorded_at,expires_at`;
type SqlFragment=ReturnType<typeof sql>;
const newlyImportedHistory=(bindingId:string|SqlFragment,after:string|SqlFragment)=>sql`EXISTS (
 SELECT 1 FROM expected_roster_catalogue_bindings b
 LEFT JOIN tournament_history_organizations h ON h.owner_user_id=b.owner_user_id AND h.panda_team_id=b.provider_team_id AND h.revoked_at IS NULL
 LEFT JOIN teams source ON source.opendota_team_id=h.opendota_team_id
 JOIN history_refresh_runs r ON r.team_id=coalesce(source.id,b.team_id)
 WHERE b.id=${bindingId} AND r.accepted>r.duplicates AND r.finished_at>${after}::timestamptz
)`;

export function stableExactFiveRoles(report:RoleProfilesReport,matchIds:ReadonlySet<string>){
 const players=report.history.players;
 const recent=(id:string)=>matchIds.has(id);
 const evidence=players.map(p=>new Map(p.evidence.filter(e=>recent(e.matchId)).map(e=>[e.matchId,e])));
 const common=[...(evidence[0]?.keys()??[])].filter(id=>evidence.every(rows=>rows.has(id)));
 if(common.length<3)return null;
 const lineup=TemplateLineupSchema.safeParse(players.map((p,i)=>({playerId:p.playerId,rolePos:evidence[i]!.get(common[0]!)!.rolePos})));
 if(!lineup.success)return null;
 for(const [i,p] of lineup.data.entries()){
  const profile=report.players.find(row=>row.playerId===p.playerId);
  if(!profile||[...evidence[i]!.values()].some(e=>e.rolePos!==p.rolePos)||
    profile.candidates.some(c=>c.source!=='pro_history'&&c.eligible&&!c.roles.includes(p.rolePos)))return null;
 }
 return {lineup:lineup.data,evidence:common.map(matchId=>({matchId,players:players.map((p,i)=>{
  const {rolePos,basis,proofIds,identityProofIds,fetchedAt}=evidence[i]!.get(matchId)!;
  return {playerId:p.playerId,rolePos,basis,proofIds,identityProofIds,fetchedAt};
 })}))};
}

export class AutomaticLineupRoles {
 constructor(private readonly db:Db,private readonly profiles?:RoleProfileService){}

 private async latest(teamId:string,playerIds:string[],accounts?:string[]){
  return (await sql<Row>`SELECT ${columns} FROM automatic_lineup_roles
    WHERE team_id=${teamId} AND player_ids=${playerIds}::bigint[]
    AND (${accounts??null}::bigint[] IS NULL OR account_ids=${accounts??null}::bigint[])
    AND recorded_at<=clock_timestamp() AND expires_at>clock_timestamp()
    AND NOT ${newlyImportedHistory(sql`automatic_lineup_roles.binding_id`,sql`automatic_lineup_roles.recorded_at`)}
    ORDER BY recorded_at DESC,id DESC LIMIT 1`.execute(this.db)).rows[0];
 }

 async forPlayers(teamId:string,playerIds:string[]){
  const ids=[...playerIds].sort((a,b)=>a.localeCompare(b));
  const saved=await this.latest(teamId,ids);
  if(!saved)return undefined;
  const identities=await new RoleProfileRepository(this.db).identities(ids);
  if(!identities.every((p,i)=>p.identityStatus==='verified'&&p.accountIds[0]===saved.account_ids[i]))return undefined;
  return format(saved);
 }

 /** Read-only inference shared by the existing cache writer and the preparation authority. */
 async infer(ownerId:string,teamId:string,selection:readonly {playerId:string;accountId:string}[],cutoffAt?:string){
  if(!this.profiles)return null;
  const players=[...selection].sort((a,b)=>a.playerId.localeCompare(b.playerId)),playerIds=players.map(p=>p.playerId),accounts=players.map(p=>p.accountId);
  const report=await this.profiles.report(ownerId,{teamId,playerIds,refreshProfiles:false,...(cutoffAt?{cutoffAt}:{})});
  if(!players.every(player=>report.players.some(p=>p.playerId===player.playerId&&p.identityStatus==='verified'&&p.accountIds[0]===player.accountId)))return null;
  const cutoff=report.history.cutoffAt,from=new Date(Date.parse(cutoff)-MAX_MAP_AGE_MS).toISOString();
  const mapIds=[...new Set(report.history.players.flatMap(p=>p.evidence.map(e=>e.matchId)))];
  if(mapIds.length<3)return null;
  const sides=(await sql<{match_id:string}>`SELECT p.match_id FROM match_players p JOIN matches m ON m.id=p.match_id
    JOIN unnest(${playerIds}::bigint[],${accounts}::bigint[]) AS chosen(player_id,account_id)
      ON p.player_id=chosen.player_id AND p.source_account_id=chosen.account_id
    WHERE p.match_id=ANY(${mapIds}::bigint[]) AND (p.player_slot BETWEEN 0 AND 4 OR p.player_slot BETWEEN 128 AND 132)
      AND m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
      AND m.started_at>=${from}::timestamptz AND m.started_at+make_interval(secs=>m.duration_seconds)<=${cutoff}::timestamptz
    GROUP BY p.match_id,(p.player_slot>=128) HAVING count(DISTINCT p.player_id)=5`.execute(this.db)).rows;
  const result=stableExactFiveRoles(report,new Set(sides.map(row=>row.match_id)));
  if(!result)return null;
  return {...result,report,policyVersion:POLICY};
 }

 async prepare(ownerId:string,binding:RosterCatalogueBinding){
  if(!binding.usable||!this.profiles)return null;
  const players=sortedPlayers(binding),playerIds=players.map(p=>p.playerId),accounts=players.map(p=>p.accountId);
  const previous=await this.latest(binding.teamId,playerIds,accounts);
  if(previous)return format(previous);
  const result=await this.infer(ownerId,binding.teamId,players);
  if(!result)return null;
  const {report}=result;

  return this.db.transaction().execute(async tx=>{
   const actor=(await sql`SELECT id FROM app_users WHERE id=${ownerId}::uuid AND account_role='owner' AND is_active FOR SHARE`.execute(tx)).rows[0];
   if(!actor)return null;
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lineup-template-team:'+binding.teamId},0))`.execute(tx);
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`catalogue-binding:${ownerId}:${binding.providerTeamId}`},0))`.execute(tx);
   const latest=(await sql<{id:string;revision:number}>`SELECT id,revision FROM expected_roster_catalogue_bindings
     WHERE owner_user_id=${ownerId}::uuid AND provider_team_id=${binding.providerTeamId} ORDER BY revision DESC LIMIT 1`.execute(tx)).rows[0];
   if(!latest||latest.revision!==binding.revision)return null;
   const manual=await new LineupTemplateRepository(tx).current(binding.teamId);
   if(templateMatchesPlayers(binding.teamId,playerIds,manual))return null;
   const replay=await new AutomaticLineupRoles(tx).latest(binding.teamId,playerIds,accounts);
   if(replay)return format(replay);
   const {changed}=(await sql<{changed:boolean}>`SELECT ${newlyImportedHistory(latest.id,report.history.snapshotAt)} AS changed`.execute(tx)).rows[0]!;
   if(changed)return null;
   const row=(await sql<Row>`INSERT INTO automatic_lineup_roles(team_id,binding_id,player_ids,account_ids,lineup,evidence,policy_version,expires_at)
     VALUES(${binding.teamId},${latest.id},${playerIds}::bigint[],${accounts}::bigint[],${JSON.stringify(result.lineup)}::jsonb,
     ${JSON.stringify(result.evidence)}::jsonb,${POLICY},clock_timestamp()+interval '24 hours') RETURNING ${columns}`.execute(tx)).rows[0]!;
   return format(row);
  });
 }
}
