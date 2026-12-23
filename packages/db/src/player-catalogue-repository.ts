import {createHash} from 'node:crypto';
import {sql,type Db} from './index.js';
import type {RosterCatalogueApply,RosterCatalogueCandidate} from '@dota/contracts';
import {RoleProfileRepository} from './role-profile-repository.js';
import {RosterCatalogueError} from './roster-catalogue-repository.js';
type Link={playerId:string;accountId:string;decisionId:string};
export type HistoryTeam={id:string;externalTeamId:string;name:string;matchIds:string[]|null};
export class PlayerCatalogueRepository{
 constructor(private readonly db:Db){}
 async link(owner:string,providerPlayerId:string){
  let rows=(await sql<Link>`SELECT player_id AS "playerId",account_id AS "accountId",'global:'||id AS "decisionId" FROM provider_player_links
   WHERE owner_user_id=${owner}::uuid AND external_player_id=${providerPlayerId} ORDER BY id DESC LIMIT 1`.execute(this.db)).rows;
  // Conservative compatibility: latest five per team, no arbitrary winner between conflicting teams.
  if(!rows.length)rows=(await sql<Link>`WITH current AS (SELECT DISTINCT ON(provider_team_id) id,binding FROM expected_roster_catalogue_bindings
    WHERE owner_user_id=${owner}::uuid ORDER BY provider_team_id,revision DESC)
   SELECT DISTINCT p->>'playerId' AS "playerId",p->>'accountId' AS "accountId",'legacy:'||c.id AS "decisionId"
   FROM current c CROSS JOIN LATERAL jsonb_array_elements(c.binding->'players') p WHERE p->>'providerPlayerId'=${providerPlayerId}
   ORDER BY "decisionId"`.execute(this.db)).rows;
  const token=createHash('sha256').update(JSON.stringify({owner,providerPlayerId,rows})).digest('hex');
  const unique=[...new Map(rows.map(r=>[r.accountId+':'+r.playerId,r])).values()];return {token,rows:unique};
 }
 async checkLinks(owner:string,request:RosterCatalogueApply){
  for(const p of request.players){const link=await this.link(owner,p.providerPlayerId);
   if(p.linkToken&&p.linkToken!==link.token)throw new RosterCatalogueError('conflict');
   if(!p.linkToken&&link.rows.some(r=>r.accountId!==p.accountId)){
    // Legacy clients already send an optimistic team revision. It authorizes only that team's current decision.
    const compatible=link.rows.length===1&&(await sql`SELECT 1 FROM provider_player_links l JOIN expected_roster_catalogue_bindings b ON b.id=l.binding_id
     WHERE 'global:'||l.id=${link.rows[0]!.decisionId} AND b.owner_user_id=${owner}::uuid AND b.provider_team_id=${request.providerTeamId}
     AND b.revision=${request.expectedRevision}`.execute(this.db)).rows.length===1;
    if(!compatible)throw new RosterCatalogueError('conflict');
   }
  }
 }
 async cards(ids:readonly string[],matchedName=''):Promise<RosterCatalogueCandidate[]>{
  if(!ids.length)return [];
  const now=new Date().toISOString(),identities=await new RoleProfileRepository(this.db).identities(ids);
  const rows=(await sql<{id:string;nickname:string;aliases:string[];observed:Date|null;n:number}>`SELECT p.id,p.nickname,
   ARRAY(SELECT a.alias FROM player_alias_history a WHERE a.player_id=p.id AND a.observed_at<=${now}
    AND (a.known_at IS NULL OR a.known_at<=${now}) GROUP BY a.alias
    ORDER BY (lower(normalize(btrim(a.alias),NFKC) COLLATE "und-x-icu")=${matchedName}) DESC,a.alias LIMIT 30) aliases,
   (SELECT max(fetched_at) FROM player_account_evidence e WHERE e.player_id=p.id AND e.fetched_at<=${now}) observed,
   (SELECT count(DISTINCT m.id)::int FROM match_players mp JOIN matches m ON m.id=mp.match_id WHERE mp.player_id=p.id
    AND m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
    AND m.started_at<${now} AND m.started_at+make_interval(secs=>m.duration_seconds)<=${now}) n
   FROM players p WHERE p.id=ANY(${ids}::bigint[]) ORDER BY p.id`.execute(this.db)).rows;
  return rows.flatMap(p=>{const identity=identities.find(i=>i.playerId===p.id);if(identity?.identityStatus!=='verified')return [];
   return [{id:identity.accountIds[0]!,name:p.nickname,localPlayerId:p.id,teamId:null,teamName:null,aliases:p.aliases,proMaps:p.n,
    ...(p.observed?{observedAt:p.observed.toISOString()}:{}),reason:'Подтверждённый локальный аккаунт; совпадение ника не подтверждает участие'}];});
 }
 private async sharedRosterMaps(links:readonly {accountId:string;localPlayerId:string}[],rejectedIds:readonly string[]){
  if(links.length<3||links.length>5||new Set(links.map(p=>p.accountId)).size!==links.length||
     new Set(links.map(p=>p.localPlayerId)).size!==links.length)return null;
  const rows=(await sql<HistoryTeam & {maps:number}>`
   WITH anchors AS (SELECT * FROM unnest(${links.map(p=>p.accountId)}::bigint[],${links.map(p=>p.localPlayerId)}::bigint[]) AS a(account_id,player_id)),
   sides AS (
    SELECT m.id,m.started_at,t.id AS team_id
    FROM anchors a JOIN match_players mp ON mp.source_account_id=a.account_id AND mp.player_id=a.player_id
    JOIN matches m ON m.id=mp.match_id
    JOIN teams t ON t.id=CASE WHEN mp.side='radiant' AND mp.player_slot BETWEEN 0 AND 4 THEN m.radiant_team_id
                             WHEN mp.side='dire' AND mp.player_slot BETWEEN 128 AND 132 THEN m.dire_team_id END
    WHERE t.opendota_team_id IS NOT NULL AND t.opendota_team_id<>ALL(${rejectedIds}::bigint[])
     AND m.radiant_team_id IS DISTINCT FROM m.dire_team_id
     AND (mp.team_id IS NULL OR mp.team_id=t.id)
     AND m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
     AND m.started_at>=now()-interval '45 days' AND m.started_at+make_interval(secs=>m.duration_seconds)<=now()
     AND NOT EXISTS (SELECT 1 FROM match_players other WHERE other.match_id=m.id AND other.player_slot<>mp.player_slot
      AND (other.player_id=mp.player_id OR other.source_account_id=mp.source_account_id))
    GROUP BY m.id,m.started_at,t.id HAVING count(DISTINCT a.account_id)>=3
   )
   SELECT t.id,t.opendota_team_id AS "externalTeamId",t.name,
    (array_agg(s.id::text ORDER BY s.started_at DESC,s.id DESC))[1:10] AS "matchIds",count(*)::int AS maps
   FROM sides s JOIN teams t ON t.id=s.team_id GROUP BY t.id LIMIT 2`.execute(this.db)).rows;
  return rows.length===1&&rows[0]!.maps>=2?rows[0]!:null;
 }
 async tournamentHistoryCandidate(teamName:string|null,links:readonly {accountId:string;localPlayerId:string}[],rejectedIds:readonly string[]){
  const candidate=await this.sharedRosterMaps(links,rejectedIds);
  if(!candidate)return null;
  const named=await this.namedHistoryTeams(teamName,rejectedIds);
  return named.every(team=>team.id===candidate.id)?candidate:null;
 }
 private async namedHistoryTeams(teamName:string|null,rejectedIds:readonly string[]){
  if(!teamName?.trim())return [];
  return (await sql<HistoryTeam>`SELECT id,opendota_team_id AS "externalTeamId",name,NULL AS "matchIds" FROM teams
   WHERE lower(name)=lower(${teamName.trim()}) AND opendota_team_id IS NOT NULL AND opendota_team_id<>ALL(${rejectedIds}::bigint[]) LIMIT 2`.execute(this.db)).rows;
 }
 async resolveHistoryTeam(openDotaTeamId:string|null,teamName:string|null,links:readonly {accountId:string;localPlayerId:string}[]=[],rejectedIds:readonly string[]=[]):Promise<HistoryTeam|null>{
  const named=openDotaTeamId?(await sql<HistoryTeam>`SELECT id,opendota_team_id AS "externalTeamId",name,NULL AS "matchIds" FROM teams
   WHERE opendota_team_id=${openDotaTeamId}::bigint`.execute(this.db)).rows:await this.namedHistoryTeams(teamName,rejectedIds);
  if(named.length===1)return named[0]!;
  return !openDotaTeamId&&!named.length?this.sharedRosterMaps(links,rejectedIds):null;
 }
 async recentTeamAccounts(openDotaTeamId:string|null,teamName:string|null,links:readonly {accountId:string;localPlayerId:string}[]=[]){
  return this.historyAccounts(await this.resolveHistoryTeam(openDotaTeamId,teamName,links));
 }
 async latestHistoryFive(team:HistoryTeam){
  const {rows}=await sql<{mapId:string;startedAt:Date;side:'radiant'|'dire';mapPlayers:{accountId:string;name:string|null}[]}>`
   SELECT m.id::text AS "mapId",m.started_at AS "startedAt",
    CASE WHEN m.radiant_team_id=${team.id} THEN 'radiant' ELSE 'dire' END AS side,
    lineup.players AS "mapPlayers"
   FROM matches m
   CROSS JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object('accountId',p.source_account_id::text,'name',p.player_name_snapshot) ORDER BY p.player_slot) AS players
    FROM match_players p
    WHERE p.match_id=m.id AND p.player_id IS NOT NULL AND p.source_account_id BETWEEN 1 AND 4294967295
     AND (p.team_id IS NULL OR p.team_id=${team.id})
     AND p.side=CASE WHEN m.radiant_team_id=${team.id} THEN 'radiant' ELSE 'dire' END
     AND NOT EXISTS (
      SELECT 1 FROM match_players other WHERE other.match_id=m.id AND other.player_slot<>p.player_slot
       AND (other.source_account_id=p.source_account_id OR other.player_id=p.player_id))
    HAVING count(*)=5
   ) lineup
   WHERE (m.radiant_team_id=${team.id} OR m.dire_team_id=${team.id})
    AND m.radiant_team_id IS DISTINCT FROM m.dire_team_id
    AND ${team.matchIds?sql`m.id=ANY(${team.matchIds}::bigint[])`:sql`true`}
    AND m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
    AND m.started_at<now() AND m.started_at+make_interval(secs=>m.duration_seconds)<=now()
   ORDER BY m.started_at DESC,m.id DESC LIMIT 1`.execute(this.db);
  const latest=rows[0];
  return latest?{...latest,startedAt:latest.startedAt.toISOString()}:null;
 }
 async historyAccounts(team:HistoryTeam|null){
  if(!team)return [];
  const rows=(await sql<{player_id:string;source_account_id:string;match_id:string;started_at:Date;maps:number;team_name:string;player_name_snapshot:string|null}>`
   WITH recent AS (SELECT m.id,m.started_at,t.name AS team_name,t.id AS team_id,m.radiant_team_id=t.id AS radiant
    FROM matches m JOIN teams t ON t.id IN (m.radiant_team_id,m.dire_team_id)
    WHERE t.id=${team.id} AND ${team.matchIds?sql`m.id=ANY(${team.matchIds}::bigint[])`:sql`true`} AND m.is_pro IS TRUE AND m.ingest_state<>'conflict'
     AND m.radiant_win IS NOT NULL AND m.duration_seconds>0 AND m.started_at>=now()-interval '45 days'
     AND m.started_at+make_interval(secs=>m.duration_seconds)<=now()
    ORDER BY m.started_at DESC,m.id DESC LIMIT 10)
   SELECT DISTINCT ON (mp.player_id,mp.source_account_id) mp.player_id,mp.source_account_id,r.id AS match_id,
    r.started_at,r.team_name,mp.player_name_snapshot,count(*) OVER (PARTITION BY mp.player_id,mp.source_account_id)::int AS maps
   FROM recent r JOIN match_players mp ON mp.match_id=r.id
   WHERE mp.player_id IS NOT NULL AND mp.source_account_id IS NOT NULL AND (mp.team_id IS NULL OR mp.team_id=r.team_id)
    AND NOT EXISTS (SELECT 1 FROM match_players other WHERE other.match_id=mp.match_id AND other.player_slot<>mp.player_slot
     AND (other.player_id=mp.player_id OR other.source_account_id=mp.source_account_id))
    AND ((r.radiant IS TRUE AND mp.player_slot BETWEEN 0 AND 4 AND mp.side='radiant')
      OR (r.radiant IS NOT TRUE AND mp.player_slot BETWEEN 128 AND 132 AND mp.side='dire'))
   ORDER BY mp.player_id,mp.source_account_id,r.started_at DESC,r.id DESC`.execute(this.db)).rows;
  const cards=await this.cards(rows.map(row=>row.player_id));
  return rows.flatMap(row=>{
   const account=cards.find(c=>c.localPlayerId===row.player_id&&c.id===row.source_account_id);
   return account?[{account,matchId:row.match_id,startedAt:row.started_at.toISOString(),maps:row.maps,
    teamName:row.team_name,nameAtMatch:row.player_name_snapshot,...(team.matchIds?{sharedRoster:true as const}:{})}]:[];
  }).sort((a,b)=>b.startedAt.localeCompare(a.startedAt)||b.maps-a.maps);
 }
 async search(query:string){
  const q=query.trim().normalize('NFKC').toLowerCase();if(!q)return [];
  // A trailing dash in the registration may be absent from a recorded nickname.
  // This only widens the suggestion list. link() still requires a provider ID.
  const variant=/^[\p{L}\p{N}]{3,}-$/u.test(q)&&/\p{L}/u.test(q)?q.slice(0,-1):null;
  const ids=(await sql<{id:string}>`WITH names AS (
    SELECT id,lower(normalize(btrim(nickname),NFKC) COLLATE "und-x-icu") AS label FROM players
    UNION ALL SELECT player_id,lower(normalize(btrim(alias),NFKC) COLLATE "und-x-icu") FROM player_alias_history
      WHERE observed_at<=now() AND (known_at IS NULL OR known_at<=now())
   ), matches AS (
    SELECT id,CASE WHEN label=${q} THEN 1 WHEN label=${variant} THEN 2 ELSE 3 END AS priority
      FROM names WHERE position(${q} in label)>0 OR label=${variant}
    UNION ALL SELECT id,0 FROM players WHERE opendota_account_id::text=${q}
    UNION ALL SELECT player_id,0 FROM player_account_evidence WHERE external_account_id=${q}
    UNION ALL SELECT player_id,0 FROM player_external_accounts WHERE external_account_id=${q}
   ) SELECT id FROM matches WHERE id IS NOT NULL GROUP BY id ORDER BY min(priority),id LIMIT 25`.execute(this.db)).rows.map(p=>p.id);
  return this.cards(ids,q);
 }
}
