import {createHash} from 'node:crypto';
import {professionalNames} from './liquipedia-player-ids.js';
import reviewedAliases from './reviewed-professional-aliases.json' with {type:'json'};
import {RecentFiveSchema,RecentLeagueListSchema,TournamentReviewListSchema,type RecentFive,type RecentLeagueList,type TournamentReviewList} from '@dota/contracts';
import {configuredScheduleAuthority,PlayerCatalogueRepository,sql,withScheduleAuthority,type Db} from '@dota/db';
import {catalogueMapOrganizations,cataloguePlayerDirectory,catalogueProfileCandidate,CatalogueObservationSchema,discoveryQuery} from '@dota/ingestion';
import type {SteamAliasClient} from '@dota/ingestion';
import {SteamRefreshSchema,type SteamProgress,type SteamRefresh} from '../catalog/lineup-templates-contract.js';

type Row={body:string;digest:string;league_id:string;checked:Date};
export function parseReviewList(r:Row,tournamentId:string){
 if(createHash('sha256').update(r.body).digest('hex')!==r.digest)throw Error('invalid_cache');
 // OpenDota stores a shared league body. Valve lists are bound to an explicit stage.
 const body=JSON.parse(r.body);
 const list=TournamentReviewListSchema.parse({tournamentId,...body});
 if(list.tournamentId!==tournamentId||('grid' in list&&body.tournamentId!==tournamentId)||
    list.leagueId!==r.league_id||list.checkedAt!==r.checked.toISOString())throw Error('invalid_binding');
 return list;
}
export const teamLabel=(name:string|null)=>discoveryQuery(name??'').replace(/[ _-]+/g,' ');
const signature=(players:{accountId:string}[])=>players.map(p=>p.accountId).sort().join(',');
type Ready=Extract<RecentFive['map'],{status:'ready'}>;
type Hit={map:Ready;side:Ready['sides'][number];league:string};

// A repeated stage or another receipt of a map is not another observation.
// Contradictory league, time, team or slot evidence invalidates that map.
export function recentGroups(lists:(TournamentReviewList|RecentLeagueList)[],name:string,now:string){
 return recentHistory(lists,name,now).groups;
}

export function recentHistory(lists:(TournamentReviewList|RecentLeagueList)[],name:string,now:string,accounts?:ReadonlySet<string>){
 const key=teamLabel(name),seen=new Map<string,string>(),bad=new Set<string>(),hits=new Map<string,Hit>();
 const other=new Map<string,string>();
 for(const list of lists){
  if(!key||Date.parse(list.checkedAt)>Date.parse(now))continue;
  for(const map of list.maps){
   if(map.status!=='ready'||map.source.fetchedAt>now||map.startedAt>=map.source.fetchedAt||Date.parse(map.startedAt)>=Date.parse(now)||
      Date.parse(map.startedAt)<Date.parse(now)-30*86400000)continue;
   const fingerprint=JSON.stringify([list.leagueId,map.startedAt,map.sides.map(s=>
    [s.externalTeamId,teamLabel(s.name),signature(s.players??[])])]);
   if(seen.has(map.mapId)&&seen.get(map.mapId)!==fingerprint)bad.add(map.mapId);
   seen.set(map.mapId,fingerprint);
   const matching=map.sides.filter(s=>accounts?
    accounts.size>=3&&accounts.size<=5&&new Set(s.players?.filter(p=>accounts.has(p.accountId)).map(p=>p.accountId)).size>=3:
    teamLabel(s.name)===key);
   // A later appearance elsewhere blocks the fallback, even when it is a
   // single map that will not be displayed as a repeated five.
   for(const s of map.sides)if(matching.length!==1||s!==matching[0]||!s.externalTeamId){
    for(const p of s.players??[])if(map.startedAt>(other.get(p.accountId)??''))other.set(p.accountId,map.startedAt);
   }
   const side=matching[0];
   if(matching.length!==1||!side?.players||!side.externalTeamId)continue;
   const prior=hits.get(map.mapId);
   if(!prior||prior.map.source.fetchedAt<map.source.fetchedAt)hits.set(map.mapId,{map,side,league:list.leagueId});
  }
 }
 const groups=new Map<string,Hit[]>();
 const byAccount=new Map<string,Hit[]>();
 for(const hit of [...hits.values()].sort((a,b)=>b.map.startedAt.localeCompare(a.map.startedAt)||b.map.mapId.localeCompare(a.map.mapId))){
  if(bad.has(hit.map.mapId))continue;
  for(const p of hit.side.players!){
   const history=byAccount.get(p.accountId)??[];
   history.push(hit);byAccount.set(p.accountId,history);
  }
  const five=signature(hit.side.players!);
  const group=groups.get(five)??[];
  group.push(hit);groups.set(five,group);
 }
 // Evidence of play, never a transfer date. A replacement elsewhere on
 // the roster must not erase the individual account's earlier appearance.
 function priorAppearance(accountId:string,mapId:string){
  const history=byAccount.get(accountId),latest=history?.[0];
  if(!history||!latest||latest.map.mapId!==mapId||!latest.side.externalTeamId)return;
  const teamId=latest.side.externalTeamId;
  const prior=history.find(h=>h.side.externalTeamId===teamId&&h.map.startedAt>(other.get(accountId)??'')&&
    h.map.startedAt.slice(0,10)<latest.map.startedAt.slice(0,10));
  if(prior)return {teamId,mapId:prior.map.mapId,startedAt:prior.map.startedAt,observedAt:prior.map.source.fetchedAt};
 }
 const all=[...groups.values()];
 return {groups:all.filter(g=>g.length>=2).slice(0,3),eligibleMaps:all.reduce((n,g)=>n+g.length,0),priorAppearance};
}

type Label=RecentFive['labels'][number];
export function recentFive(group:Hit[],now:string,details:Map<string,unknown>,catalogue:Label[]):RecentFive{
 const {map,side}=group[0]!;
 const labels:Label[]=[],seen=new Set<string>();
 function add(label:Label){
  const key=label.accountId+':'+discoveryQuery(label.name);
  if(!label.name.trim()||label.name.trim()==='ID '+label.accountId||label.name.length>256||seen.has(key)||label.observedAt>now)return;
  seen.add(key);labels.push(label);
 }
 for(const hit of group){
  const {mapId,startedAt}=hit.map;
  for(const p of hit.side.players!)for(const name of [p.name,p.persona]){
   if(name)add({accountId:p.accountId,name,source:'map',mapId,observedAt:hit.map.source.fetchedAt});
  }
  if(!details.has(mapId))continue;
  try{
   const detail=catalogueMapOrganizations(details.get(mapId),mapId,true);
   if(detail.status!=='ready'||detail.startedAt!==startedAt)continue;
   const actual=detail.sides.find(s=>s.side===hit.side.side);
   if(!actual?.players||actual.externalTeamId!==hit.side.externalTeamId||
      signature(actual.players)!==signature(hit.side.players!))continue;
   for(const p of actual.players)for(const name of [p.name,p.persona]){
    if(name)add({accountId:p.accountId,name,source:'detail',mapId,observedAt:detail.source.fetchedAt});
   }
  }catch{ /* Ignore an invalid optional receipt without losing the source five. */ }
 }
 for(const l of catalogue)if(side.players!.some(p=>p.accountId===l.accountId))add(l);
 return RecentFiveSchema.parse({map,side:side.side,checkedAt:now,count:group.length,
  teamIds:[...new Set(group.map(h=>h.side.externalTeamId))],leagueIds:[...new Set(group.map(h=>h.league))],
  labels:side.players!.flatMap(p=>labels.filter(l=>l.accountId===p.accountId).slice(0,50))});
}

async function cachedNames(db:Db,accounts:string[],now:string){
 const {rows}=await sql<{id:string}>`SELECT DISTINCT player_id::text id FROM player_account_evidence
  WHERE external_account_id=ANY(${accounts}::text[]) UNION SELECT DISTINCT player_id::text id
  FROM player_external_accounts WHERE external_account_id=ANY(${accounts}::text[])`.execute(db);
 const cards=await new PlayerCatalogueRepository(db).cards(rows.map(r=>r.id));
 const names:Label[]=[];
 for(const c of cards)for(const name of [c.name,...c.aliases??[]])
  names.push({name,accountId:c.id,source:'local',observedAt:now});
 return names;
}

export function parseLeagueList(r:Row){
 if(createHash('sha256').update(r.body).digest('hex')!==r.digest)throw Error('invalid_cache');
 const list=RecentLeagueListSchema.parse(JSON.parse(r.body));
 if(list.leagueId!==r.league_id||list.checkedAt!==r.checked.toISOString())throw Error('invalid_binding');
 return list;
}

export async function readRecentLists(remote:Db,name:string,now:string,accounts?:ReadonlySet<string>){
 const selection=accounts?sql`(SELECT count(DISTINCT p->>'accountId') FROM jsonb_array_elements(s->'players') p
  WHERE p->>'accountId'=ANY(${[...accounts]}::text[]))>=3`:
  sql`regexp_replace(lower(normalize(btrim(s->>'name'),NFKC)), '[ _-]+',' ','g')=${teamLabel(name)}`;
 const filter=sql`checked<=${now}::timestamptz AND EXISTS (
   SELECT FROM jsonb_array_elements(body::jsonb->'maps') m,
    LATERAL jsonb_array_elements(m->'sides') s
   WHERE ${selection})`;
 const {rows}=await sql<Row&{stage:string}>`
  SELECT stage,body,digest,league_id,checked FROM tournament_maps.available
  WHERE ${filter} ORDER BY checked DESC,stage LIMIT 24`.execute(remote);
 const lists:(TournamentReviewList|RecentLeagueList)[]=rows.map(r=>parseReviewList(r,r.stage));
 // A workstation can be upgraded before the authority. Never discard valid
 // stage receipts if a supplemental cache is missing or damaged.
 try{
  const [view]=(await sql<{enabled:boolean}>`SELECT to_regclass('tournament_maps.recent_leagues') IS NOT NULL AS enabled`.execute(remote)).rows;
  if(view?.enabled){
   const extra=await sql<Row>`SELECT body,digest,league_id,checked FROM tournament_maps.recent_leagues
    WHERE ${filter} ORDER BY checked DESC,league_id LIMIT 8`.execute(remote);
   lists.push(...extra.rows.map(parseLeagueList));
  }
 }catch{return {lists,recentFivesUnavailable:true as const};}
 return {lists};
}

type ProfileLookup=(accountId:string)=>Promise<unknown>;
// Only the side selected by the league review can supply IDs. A current profile
// is a dated spelling hint, never a new participant, identity link or map name.
export async function fillProfileNames(fives:RecentFive[],cached:Map<string,unknown>,
 blocked:Set<string>,lookup?:ProfileLookup){
 const missing=fives.map(five=>{
  const named=new Set(five.labels.map(l=>l.accountId));
  const side=five.map.sides.find(s=>s.side===five.side);
  return (side?.players??[]).map(p=>p.accountId).filter(id=>!named.has(id));
 });
 const names=new Map<string,Label>();
 let requested=false;
 for(const accountId of new Set(missing.flat())){
  try{
   let raw=cached.get(accountId);
   if(!cached.has(accountId)){
    if(!lookup||requested||blocked.has(accountId))continue;
    requested=true;
    raw=await lookup(accountId);
   }
   const observation=CatalogueObservationSchema.parse(raw);
   const {name}=catalogueProfileCandidate(observation,accountId);
   if(name!=='ID '+accountId)names.set(accountId,{name,accountId,source:'profile',observedAt:observation.source.fetchedAt});
  }catch{ /* A missing or mismatched profile must not hide a verified five. */ }
 }
 const checkedAt=new Date().toISOString();
 return fives.map((five,i)=>{
  const extra=missing[i]!.flatMap(id=>names.get(id)??[]);
  if(!extra.length)return five;
  return RecentFiveSchema.parse({...five,checkedAt,labels:[...five.labels,...extra]});
 });
}

export const steamNameKey=(text:string)=>text.normalize('NFKC').trim().toLowerCase();
export function steamScope(stage:string,team:{providerTeamId:string;name:string|null;players:{providerPlayerId:string;name:string|null}[]}){
 const players=team.players.map(p=>[p.providerPlayerId,steamNameKey(p.name??'')] as const)
  .sort(([a],[b])=>a<b?-1:a>b?1:0);
 return createHash('sha256').update(JSON.stringify([stage,team.providerTeamId,teamLabel(team.name),players])).digest('hex');
}

type ProgressRow={account_id:string;state:string;at_time:Date|null;as_of:Date;fresh:boolean;
 pause:string|null;until_at:Date|null;matches:string[]|null};
export async function sharedSteamProgress(remote:Db,scope:string,ids:string[]):Promise<SteamProgress|undefined>{
 return (await sharedSteamSnapshot(remote,scope,ids,[]))?.progress;
}

// Read the current queue and its exact matches in a single PostgreSQL snapshot.
// The server supplies names from the cached registration, never from the browser.
export async function sharedSteamSnapshot(remote:Db,scope:string,ids:string[],names:(string|null)[]):Promise<SteamRefresh|undefined>{
 if(!ids.length)return undefined;
 const unavailable={progress:{status:'unavailable' as const},aliases:[]};
 try{
  const [view]=(await sql<{enabled:boolean}>`SELECT to_regclass('steam_aliases.progress') IS NOT NULL AS enabled`.execute(remote)).rows;
  if(!view?.enabled)return undefined;
  const {rows}=await sql<ProgressRow>`SELECT account_id,state,at_time,as_of,fresh,pause,until_at,a.matches
   FROM steam_aliases.progress p LEFT JOIN steam_aliases.available a USING(account_id)
   WHERE p.scope=${scope} AND account_id=ANY(${ids}::text[]) ORDER BY account_id`.execute(remote);
  const first=rows[0];
  if(!first)return undefined;
  if(!first.fresh)return unavailable;
  const spellings=new Map(names.flatMap(n=>n?.trim()?[[steamNameKey(n),n] as const]:[]));
  const aliases=rows.flatMap(r=>r.state==='matched'?[...spellings.values()]
   .filter(name=>r.matches?.includes(steamMatchDigest(r.account_id,name)))
   .map(name=>({accountId:r.account_id,name,observedAt:r.at_time?.toISOString()})):[]);
  return SteamRefreshSchema.parse({aliases,progress:{status:'ready',asOf:first.as_of.toISOString(),
   pause:first.pause?{reason:first.pause,until:first.until_at?.toISOString()}:null,
   accounts:rows.map(r=>({accountId:r.account_id,state:r.state,at:r.at_time?.toISOString()??null}))}});
 }catch{return unavailable;}
}
export const steamMatchDigest=(id:string,name:string)=>createHash('sha256')
 .update(JSON.stringify([id,steamNameKey(name)])).digest('hex');

// Only project spellings from the current registration. A miss in the shared
// cache must not trigger another HTTP call from each workstation.
export async function sharedSteamLookup(remote:Db,ids:string[],roster:(string|null)[],now:string){
 try{
  const [schema]=(await sql<{enabled:boolean}>`SELECT to_regnamespace('steam_aliases') IS NOT NULL AS enabled`.execute(remote)).rows;
  if(!schema?.enabled)return undefined;
  const {rows}=await sql<{account_id:string;matches:string[];checked_at:Date}>`
   SELECT account_id,matches,checked_at FROM steam_aliases.available
   WHERE account_id=ANY(${ids}::text[]) AND checked_at<=${now}::timestamptz`.execute(remote);
  return {async lookup(requested:string[]){
   return rows.filter(r=>requested.includes(r.account_id)).map(r=>({
    accountId:r.account_id,fetchedAt:r.checked_at.toISOString(),
    names:roster.filter((name):name is string=>!!name&&r.matches.includes(steamMatchDigest(r.account_id,name)))
   }));
  }};
 }catch{return {async lookup(){return [];}};}
}

// Steam users can change their names freely. Show only exact registration
// spellings on unresolved accounts, without changing any provider receipt.
export async function addSteamAliases(fives:RecentFive[],roster:(string|null)[],linked:ReadonlySet<string>,
 client:Pick<SteamAliasClient,'lookup'>){
 const normalize=steamNameKey;
 const names=new Set(roster.flatMap(n=>n?[normalize(n)]:[]).filter(Boolean));
 if(!names.size)return fives;
 const targets=fives.map(five=>{
  const resolved=new Set(five.labels.filter(l=>names.has(normalize(l.name))).map(l=>l.accountId));
  const side=five.map.sides.find(s=>s.side===five.side);
  return new Set((side?.players??[]).map(p=>p.accountId).filter(id=>!linked.has(id)&&!resolved.has(id)));
 });
 const ids=[...new Set(targets.flatMap(set=>[...set]))];
 if(!ids.length)return fives;
 const observations=await client.lookup(ids).catch(()=>[]);
 const checkedAt=new Date().toISOString();
 return fives.map((five,i)=>{
  const extra:Label[]=[];
  for(const entry of observations){
   if(!targets[i]!.has(entry.accountId)||entry.fetchedAt>checkedAt)continue;
   const seen=new Set<string>();
   for(const name of entry.names){
    const key=normalize(name);
    if(!names.has(key)||seen.has(key))continue;
    seen.add(key);
    extra.push({source:'steam_alias',name,accountId:entry.accountId,observedAt:entry.fetchedAt});
   }
  }
  if(!extra.length)return five;
  const result=RecentFiveSchema.safeParse({...five,checkedAt,labels:[...five.labels,...extra]});
  return result.success?result.data:five;
 });
}

type ProLookup=(ids:string[])=>Promise<import('@dota/contracts').RoleProfileObservation[]>;
export async function addProNames(fives:RecentFive[],roster:(string|null)[],linked:ReadonlySet<string>,lookup:ProLookup,
 prior?:ReturnType<typeof recentHistory>['priorAppearance']){
 const names=new Set(roster.flatMap(n=>n?[steamNameKey(n)]:[]).filter(Boolean));
 if(!names.size)return fives;
 const targets=fives.map(five=>{
  const resolved=new Set(five.labels.filter(l=>names.has(steamNameKey(l.name))).map(l=>l.accountId));
  const side=five.map.sides.find(s=>s.side===five.side);
  return (side?.players??[]).map(p=>p.accountId).filter(id=>!linked.has(id)&&!resolved.has(id));
 });
 const ids=[...new Set(targets.flat())].slice(0,5);
 if(!ids.length)return fives;
 const observations=await lookup(ids).catch(()=>[]);
 const checkedAt=new Date().toISOString();
 return fives.map((five,i)=>{
  const labels=[...five.labels];
  for(const observation of observations){
   const p=observation.players[0];
   if(observation.provider!=='stratz'||observation.players.length!==1||!p?.accountId||!p.name?.trim()||
      !ids.includes(p.accountId)||!targets[i]!.includes(p.accountId)||p.providerPlayerId!==p.accountId||
      observation.sourceKey!=='stratz:player:'+p.accountId||observation.fetchedAt>checkedAt)continue;
   const priorAppearance=prior?.(p.accountId,five.map.mapId);
   labels.push({accountId:p.accountId,name:p.name,source:'stratz',profileTeamId:p.providerTeamId,observedAt:observation.fetchedAt,
    ...(priorAppearance&&Date.parse(priorAppearance.startedAt)>=Date.parse(checkedAt)-30*86400000?{priorAppearance}:{})});
  }
  if(labels.length===five.labels.length)return five;
  const result=RecentFiveSchema.safeParse({...five,labels,checkedAt});
  return result.success?result.data:five;
 });
}

type Registration={providerPlayerId:string;name:string|null};
// A reviewed alias is scoped to the PandaScore player. Neither an unclaimed
// fifth slot nor a matching nickname alone establishes an account.
export function addProfessionalAliases(fives:RecentFive[],registration:Registration[],linked:ReadonlySet<string>,
 prior:ReturnType<typeof recentHistory>['priorAppearance'],directory=professionalNames,aliases=reviewedAliases){
 return fives.map(five=>{
  const checkedAt=five.checkedAt;
  const labels=[...five.labels];
  for(const a of aliases){
   const {providerPlayerId,professionalName,source,accountId}=a;
   if(linked.has(accountId)||a.checkedAt>checkedAt||directory.checkedAt>checkedAt)continue;
   const candidates=registration.filter(p=>p.name&&steamNameKey(p.name)===steamNameKey(a.name));
   if(candidates.length!==1||candidates[0]!.providerPlayerId!==providerPlayerId)continue;
   const hits=directory.find(professionalName);
   if(hits.some(hit=>hit.id!==accountId))continue;
   const priorAppearance=prior(accountId,five.map.mapId);
   if(!priorAppearance||!five.map.sides.some(s=>s.side===five.side&&s.players?.some(p=>p.accountId===accountId)))continue;
   // A manually reviewed Valve roster entry is team-specific. Require
   // independent spelling evidence on the actual side, not just the tag.
   if(a.valveTeamId!==undefined){
    if(a.valveTeamId!==priorAppearance.teamId)continue;
    const matches=five.labels.filter(l=>['local','registry','map','detail','profile'].includes(l.source)&&
     steamNameKey(l.name)===steamNameKey(professionalName));
    if(!matches.length||matches.some(l=>l.accountId!==accountId))continue;
   }else if(hits.length!==1)continue;
   const observedAt=a.valveTeamId||a.checkedAt>directory.checkedAt?a.checkedAt:directory.checkedAt;
   labels.push({accountId,name:a.name,source:'professional_alias',observedAt,priorAppearance,
    aliasProof:{providerPlayerId,professionalName,source,...(a.valveTeamId?{valveTeamId:a.valveTeamId}:{directorySha256:directory.sha256})}});
  }
  if(labels.length===five.labels.length)return five;
  const parsed=RecentFiveSchema.safeParse({...five,labels,checkedAt});
  return parsed.success?parsed.data:five;
 });
}

export async function readRecentFives(db:Db,name:string|null,lookup?:ProfileLookup,linked:ReadonlySet<string>=new Set(),
 roster:(string|null)[]=[],fallback?:Pick<SteamAliasClient,'lookup'>,scope?:string,proLookup?:ProLookup,registration:Registration[]=[]){
 const url=configuredScheduleAuthority(db);
 if(!url||!name||!teamLabel(name))return {};
 try{
  const now=new Date().toISOString();
  // Filter on the authority before transferring bodies. Recheck labels and every
  // receipt locally. A miss never authorizes a provider refresh.
  const {groups,eligibleMaps,priorAppearance,warnings,ids,steam,steamProgress,recentFivesByAccounts}=await withScheduleAuthority(url,async remote=>{
   const {lists,...warnings}=await readRecentLists(remote,name,now);
   let history=recentHistory(lists,name,now),recentFivesByAccounts: true|undefined;
   if(!history.groups.length&&linked.size>=3&&linked.size<=5){
    const additional=await readRecentLists(remote,name,now,linked);
    if(additional.recentFivesUnavailable)Object.assign(warnings,{recentFivesUnavailable:true});
    const byAccounts=recentHistory([...lists,...additional.lists],name,now,linked);
    if(byAccounts.groups.length){history=byAccounts;recentFivesByAccounts=true;}
   }
   const {groups,eligibleMaps,priorAppearance}=history;
   const ids=[...new Set(groups.flatMap(g=>g[0]!.side.players!.map(p=>p.accountId)))];
   const steam=ids.length&&roster.length?await sharedSteamLookup(remote,ids,roster,now):undefined;
   const steamProgress=scope&&steam?await sharedSteamProgress(remote,scope,ids.filter(id=>!linked.has(id))):undefined;
   return {groups,eligibleMaps,priorAppearance,warnings,ids,steam,steamProgress,recentFivesByAccounts};
  });
  if(!groups.length)return warnings.recentFivesUnavailable?warnings:{recentFiveSearch:{checkedAt:now,eligibleMaps}};
  const keys=['registry',...ids.map(id=>'player:'+id),...groups.flatMap(g=>g.slice(0,10).map(h=>'map:'+h.map.mapId))];
  const cache=await sql<{source_key:string;observation:unknown}>`SELECT source_key,
    CASE WHEN expires_at>now() THEN observation END AS observation FROM roster_catalogue_cache
    WHERE source_key=ANY(${keys}::text[]) AND (expires_at>now() OR lease_until>now() OR retry_at>now())`.execute(db);
  const profiles=new Map<string,unknown>(),blocked=new Set(linked);
  const details=new Map<string,unknown>(),labels=await cachedNames(db,ids,now);
  for(const row of cache.rows){
   if(row.source_key.startsWith('player:')){
    const id=row.source_key.slice(7);
    if(row.observation)profiles.set(id,row.observation);
    else blocked.add(id);
    continue;
   }
   if(!row.observation)continue;
   if(row.source_key!=='registry'){details.set(row.source_key.slice(4),row.observation);continue;}
   try{
    const registry=CatalogueObservationSchema.parse(row.observation),find=cataloguePlayerDirectory(registry);
    for(const id of ids)for(const card of find(id,true))for(const name of [card.name,...card.aliases??[]]){
     if(name!=='ID '+id)labels.push({accountId:id,name,source:'registry',observedAt:registry.source.fetchedAt});
    }
   }catch{ /* No usable registry. Keep map evidence separate. */ }
  }
  const fives=groups.map(g=>recentFive(g,now,details,labels));
  const named=await fillProfileNames(fives,profiles,blocked,lookup);
  const client=steam??fallback;
  const combined=client?await addSteamAliases(named,roster,linked,client):named;
  const reviewed=addProfessionalAliases(combined,registration,linked,priorAppearance);
  return {...warnings,recentFivesByAccounts,steamProgress,recentFives:proLookup?await addProNames(reviewed,roster,linked,proLookup,priorAppearance):reviewed};
 }catch{return {recentFivesUnavailable:true as const};}
}
