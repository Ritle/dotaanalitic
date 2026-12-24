import {sql,type Db} from '@dota/db';
import type {RecentLeagueList,TournamentReviewList} from '@dota/contracts';
import {accountAppearances,type EvidenceSlot as Slot} from './account-appearances.js';
import {AccountEvidenceSchema,type AccountEvidence,type AccountReviewSide} from './account-evidence-contract.js';

const label=(s:string|null)=>s?.normalize('NFKC').trim().toLowerCase().replace(/[ _-]+/g,' ');

// Count observed Steam32 slots, never an alias or the union of a person's accounts.
async function proSlots(db:Db,accounts:string[],at:string,archive:boolean,appearances=false){
 return db.transaction().execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  await sql`SET LOCAL statement_timeout='5s'`.execute(tx);
  if(archive){
   const control=await sql`SELECT 1 FROM descriptive_archive_control
    WHERE singleton AND purpose='descriptive-only' AND revision=1`.execute(tx);
   if(control.rows.length!==1)throw Error('wrong_archive');
  }
  const eligible=archive?sql`m.ingest_state='accepted' AND (p.player_slot BETWEEN 0 AND 4 OR p.player_slot BETWEEN 128 AND 132)`:
   sql`m.ingest_state<>'conflict' AND (
    (p.side='radiant' AND p.player_slot BETWEEN 0 AND 4 AND (p.team_id IS NULL OR p.team_id=m.radiant_team_id))
    OR (p.side='dire' AND p.player_slot BETWEEN 128 AND 132 AND (p.team_id IS NULL OR p.team_id=m.dire_team_id)))`;
  const duplicate=archive?sql`other.source_account_id=p.source_account_id`:
   sql`other.source_account_id=p.source_account_id OR other.player_id=p.player_id`;
  // Keep the original pro count even if the source cannot identify the organization.
  const details=archive&&appearances;
  const side=sql`CASE WHEN p.player_slot BETWEEN 0 AND 4 THEN 'radiant_team' ELSE 'dire_team' END`;
  const columns=details?sql`,m.started_at started,r.fetched_at fetched,r.source_payload->>'leagueid' AS "leagueId",
   r.source_payload->(${side})->>'name' AS name,r.source_payload->>(${side}||'_id') AS "teamId"`:sql``;
  const receipt=details?sql`LEFT JOIN provider_ingest_receipts r ON r.canonical_match_id=m.id
   AND r.provider='opendota' AND r.status='accepted' AND r.fetched_at<=${at}::timestamptz
   AND r.provider_match_id::text=m.id::text AND r.source_payload->>'match_id'=m.id::text
   AND r.source_payload->>'start_time'=extract(epoch from m.started_at)::bigint::text
   AND r.source_payload->(${side})->>'team_id'=r.source_payload->>(${side}||'_id')
   AND EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.source_payload->'players')='array'
    THEN r.source_payload->'players' ELSE '[]'::jsonb END) raw
    WHERE raw->>'player_slot'=p.player_slot::text AND raw->>'account_id'=p.source_account_id::text)`:sql``;
  return (await sql<Slot>`SELECT p.source_account_id::text account,m.id::text map,p.player_slot slot ${columns}
   FROM matches m JOIN match_players p ON p.match_id=m.id
   ${receipt}
   WHERE p.source_account_id=ANY(${accounts}::bigint[]) AND m.is_pro IS TRUE AND ${eligible}
    AND m.radiant_win IS NOT NULL AND m.duration_seconds>0 AND m.started_at<${at}::timestamptz
    AND m.started_at+make_interval(secs=>m.duration_seconds)<=${at}::timestamptz
    AND NOT EXISTS (SELECT FROM match_players other WHERE other.match_id=m.id
      AND other.player_slot<>p.player_slot AND (${duplicate}))`.execute(tx)).rows;
 });
}

// null means a cache miss, undefined a failed read. A league can span several stages.
export function accountEvidence(accounts:string[],teamName:string|null,list:TournamentReviewList|null|undefined,
 slots:Slot[],archive:AccountEvidence['archive'],checkedAt:string):AccountEvidence{
 const key=label(teamName),maps=new Set<string>(),teams=new Set<string>();
 const same=new Map<string,number>(),other=new Map<string,Map<string,AccountReviewSide>>();
 const wanted=new Set(accounts);
 const fives=new Set<string>();
 let partial=false,teamMaps=0;
 for(const map of list?.maps??[]){
  if(map.status!=='ready')continue;
  maps.add(map.mapId);
  for(const side of map.sides){
   const hit=key&&label(side.name)===key;
   if(hit&&side.externalTeamId){
    teams.add(side.externalTeamId);
    if(side.players){
     teamMaps++;
     fives.add(side.players.map(p=>p.accountId).sort().join(','));
    }else partial=true;
   }
   for(const {accountId} of side.players??[]){
    if(!wanted.has(accountId))continue;
    if(hit){same.set(accountId,(same.get(accountId)??0)+1);continue;}
    if(!list||!side.externalTeamId)continue;
    // Keep distinct names for the same ID and distinct IDs for the same name.
    const groups=other.get(accountId)??new Map<string,AccountReviewSide>();
    const name=side.name?.trim()||null,group=side.externalTeamId+':'+(name??'');
    const previous=groups.get(group);
    if(previous)previous.maps++;
    if(!previous||map.startedAt>previous.startedAt||
       (map.startedAt===previous.startedAt&&BigInt(map.mapId)>BigInt(previous.mapId))){
     groups.set(group,{leagueId:list.leagueId,teamId:side.externalTeamId,name,maps:previous?.maps??1,
      mapId:map.mapId,side:side.side,startedAt:map.startedAt,provider:map.source.provider});
    }
    other.set(accountId,groups);
   }
  }
 }
 // Count appearances across numeric IDs only for a single unchanged, complete five.
 const ambiguous=teams.size>1&&(partial||fives.size!==1);
 const status=list===undefined?'unavailable':!maps.size?'no_maps':ambiguous?'ambiguous':
  !teams.size?'no_team':partial?'partial':'available';
 const history=new Map<string,Map<string,number>>(),occupied=new Map<string,string>(),conflicts=new Set<string>();
 for(const {account,map,slot} of slots){
  if(maps.has(map))continue;
  const seen=history.get(account)??new Map<string,number>();
  const previous=occupied.get(map+':'+slot);
  if(previous&&previous!==account){conflicts.add(previous);conflicts.add(account);}
  if(seen.has(map)&&seen.get(map)!==slot)conflicts.add(account);
  seen.set(map,slot);history.set(account,seen);occupied.set(map+':'+slot,account);
 }
 return AccountEvidenceSchema.parse({checkedAt,archive,
  league:{status,provider:list?('grid' in list?'valve':'opendota'):null,checkedAt:list?.checkedAt??null,
   maps:maps.size,teamMaps:ambiguous?0:teamMaps},
  items:accounts.map(accountId=>{
   const otherTeams=[...other.get(accountId)?.values()??[]].sort((a,b)=>b.startedAt.localeCompare(a.startedAt));
   return {accountId,teamMaps:status==='available'||(status==='partial'&&same.has(accountId))?same.get(accountId)??0:null,
    otherLabel:otherTeams.reduce((n,t)=>n+t.maps,0),...(otherTeams.length?{otherTeams}:{}),
    proMaps:conflicts.has(accountId)?null:history.get(accountId)?.size??0};
  })
 });
}

export async function readAccountEvidence(db:Db,archive:Db|undefined,accounts:string[],teamName:string|null,
 readList:(at:string)=>Promise<{list:TournamentReviewList|null;recent?:RecentLeagueList[]|null}>,includeAppearances=false){
 const checkedAt=new Date().toISOString();
 let incomplete=false;
 const [sources,local,extra]=await Promise.all([
  readList(checkedAt).catch(()=>undefined),proSlots(db,accounts,checkedAt,false),
  archive?proSlots(archive,accounts,checkedAt,true,includeAppearances).catch(async()=>{
   if(!includeAppearances)return null;
   incomplete=true;
   return proSlots(archive,accounts,checkedAt,true).catch(()=>null);
  }):null
 ]);
 const list=sources?.list&&sources.list.checkedAt>checkedAt?undefined:sources?.list;
 const report=accountEvidence(accounts,teamName,list,
  local.concat(extra??[]),!archive?'not_configured':extra?'included':'unavailable',checkedAt);
 if(!includeAppearances)return report;
 if(incomplete||sources?.recent===null)report.appearancesIncomplete=true;
 const appearances=accountAppearances(accounts,teamName,checkedAt,list,sources?.recent??[],extra??[]);
 for(const item of report.items){
  const rows=appearances.get(item.accountId);
  if(rows&&item.proMaps!==null)item.appearances=rows;
 }
 return AccountEvidenceSchema.parse(report);
}
