import {createHash} from 'node:crypto';
import {z} from 'zod';
import {ReviewedCurrentCatalogueSchema,ReviewedCurrentAccountsSchema,Steam32Schema,MapSteam32Schema,TournamentMapOrganizationsSchema,type RosterCatalogueCandidate,type ProvisionBatch} from '@dota/contracts';
import {MatchSchema,ProPlayersSchema,TeamSchema} from './opendota/schemas.js';
import {TeamDirectorySchema} from './opendota/team-directory.js';
import {prepareCurrentProfile} from './opendota/current-profile.js';
import {discoveryQuery,playerNameMatches} from './player-discovery.js';
export const CatalogueObservationSchema=z.object({rawBody:z.string().max(16*1024*1024),source:z.object({endpoint:z.string(),fetchedAt:z.iso.datetime({precision:3}),payloadSha256:z.string().regex(/^[a-f0-9]{64}$/)})});
export type CatalogueObservation=z.infer<typeof CatalogueObservationSchema>;
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
function payload(input:unknown,endpoint:string){const o=CatalogueObservationSchema.parse(input);
 if(o.source.endpoint!==endpoint||sha(o.rawBody)!==o.source.payloadSha256||o.source.fetchedAt>new Date().toISOString())throw new Error('catalogue_source_binding');
 return {observation:o,raw:JSON.parse(o.rawBody) as unknown};
}
const byName=(a:RosterCatalogueCandidate,b:RosterCatalogueCandidate)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id);

/** Reuse the same verified registry for all unlinked players in a preparation. */
export function cataloguePlayerDirectory(input:unknown){
 const rows=ProPlayersSchema.parse(payload(input,'/proPlayers').raw);
 const byId=new Map<string,RosterCatalogueCandidate>();
 const named:RosterCatalogueCandidate[]=[];
 const exact=new Map<string,RosterCatalogueCandidate[]>();
 for(const p of rows){
  if(!p.steamid||BigInt(p.steamid)!==76561197960265728n+BigInt(p.account_id))continue;
  const name=p.name?.trim()?p.name:p.personaname?.trim()?p.personaname:`ID ${p.account_id}`;
  const candidate={id:p.account_id,name,teamId:p.team_id??null,teamName:p.team_name??null,
   ...(p.personaname?.trim()&&p.personaname!==name?{aliases:[p.personaname]}:{})};
  byId.set(candidate.id,candidate);
  // The fallback label is for display only. A numeric roster nickname is not a Steam ID.
  if(!p.name?.trim()&&!p.personaname?.trim())continue;
  named.push(candidate);
  for(const key of new Set([p.name,p.personaname].map(n=>discoveryQuery(n??'')).filter(Boolean))){
   const matches=exact.get(key)??[];
   matches.push(candidate);
   exact.set(key,matches);
  }
 }
 return (query:string,byAccount=false)=>{
  if(byAccount){const profile=byId.get(query);return profile?[profile]:[];}
  const hits=exact.get(discoveryQuery(query));
  if(hits)return [...hits].sort(byName);
  return named.filter(p=>[p.name,...p.aliases??[]].some(n=>playerNameMatches(n,query))).sort(byName);
 };
}
export function catalogueCandidates(input:unknown,kind:'teams'|'players',query:string):RosterCatalogueCandidate[]{
 const q=query.trim().toLowerCase();
 if(kind==='players')return cataloguePlayerDirectory(input)(q,/^\d+$/.test(q)).slice(0,25);
 const registry=ProPlayersSchema.parse(payload(input,'/proPlayers').raw);
 const candidates=[...new Map(registry.filter(p=>p.team_id&&p.team_name).map(p=>[p.team_id!,{id:p.team_id!,name:p.team_name!,teamId:null,teamName:null}])).values()];
 return candidates.filter(p=>p.id===q||playerNameMatches(p.name,query)).sort(byName).slice(0,25);
}
/** Parse only numeric identities on recognized hosts. The URL is never fetched. */
export function catalogueAccountQuery(query:string):string|null{
 let value=query.trim();
 if(!/^\d+$/.test(value)){
  let url:URL;try{url=new URL(value);}catch{return null;}
  if(url.protocol!=='https:'||url.username||url.password||url.port)return null;
  const steam=url.hostname==='steamcommunity.com',host=['stratz.com','www.stratz.com','opendota.com','www.opendota.com','dotabuff.com','www.dotabuff.com'].includes(url.hostname);
  const match=url.pathname.match(steam?/^\/profiles\/(\d+)\/?$/:/^\/players\/(\d+)\/?$/);if((!host&&!steam)||!match||steam&&match[1]!.length!==17)return null;value=match[1]!;
 }
 if(/^\d{17}$/.test(value)){const account=BigInt(value)-76561197960265728n;value=String(account);}
 const parsed=Steam32Schema.safeParse(value);return parsed.success?parsed.data:null;
}
function profileReview(input:unknown,id:string,reviewedAt:string){
 const {observation}=payload(input,`/players/${id}`);
 return prepareCurrentProfile({schemaVersion:1,mode:'current_profile_capture',accountId:id,
  observation:{...observation,source:{...observation.source,provider:'opendota',knownAt:null}}},sha(JSON.stringify(observation)),{accountIds:[id],reviewedAt}).review;
}
export function catalogueProfileCandidate(input:unknown,id:string):RosterCatalogueCandidate{
 const review=profileReview(input,id,new Date().toISOString()),account=review.accounts[0]!;
 return {id,name:account.alias,teamId:null,teamName:null,profileSha256:review.source.payloadSha256};
}
/** Validate all five before any write; each profile keeps its own original numeric proof. */
export function prepareRosterReviews(registryInput:unknown,teamInput:unknown|null,selected:{accountId:string;profileSha256?:string;localPlayerId?:string}[],profiles:unknown[],reviewedAt:string):ProvisionBatch[]{
 const registry=registryInput===null?null:payload(registryInput,'/proPlayers'),rows=registry?ProPlayersSchema.parse(registry.raw):[];
 if(teamInput){const o=CatalogueObservationSchema.parse(teamInput),t=TeamSchema.parse(JSON.parse(o.rawBody));if(o.source.fetchedAt>reviewedAt||!catalogueTeamCandidate(o,t.team_id))throw new Error('catalogue_team_missing');}
 if(selected.length!==5||new Set(selected.map(p=>p.accountId)).size!==5)throw new Error('catalogue_selection_invalid');
 const accounts=selected.filter(p=>!p.profileSha256&&!p.localPlayerId).map(({accountId})=>{const row=rows.find(p=>p.account_id===accountId);if(!row?.steamid)throw new Error('catalogue_account_missing');
  return {accountId,steam64:row.steamid,alias:(row.name?.trim()||row.personaname?.trim()||`ID ${accountId}`).slice(0,120)};});
 const reviews:ProvisionBatch[]=[];
 if(accounts.length){if(!registry)throw new Error('catalogue_registry_missing');const base={schemaVersion:1,policyVersion:'reviewed-current-accounts-v1',reviewedAt,accounts,
  source:{reportSha256:sha(JSON.stringify({registry:registry.observation,selected})),payloadSha256:registry.observation.source.payloadSha256,url:'https://api.opendota.com/api/proPlayers',knownAt:registry.observation.source.fetchedAt,fetchedAt:registry.observation.source.fetchedAt}};
  if(teamInput){const observation=CatalogueObservationSchema.parse(teamInput),t=TeamSchema.parse(JSON.parse(observation.rawBody));payload(observation,`/teams/${t.team_id}`);
   reviews.push(ReviewedCurrentCatalogueSchema.parse({...base,policyVersion:'reviewed-current-catalogue-v1',teams:[{teamId:t.team_id,name:t.name,tag:t.tag??null,source:observation.source}]}));
  }else reviews.push(ReviewedCurrentAccountsSchema.parse(base));
 }
 for(const p of selected.filter(p=>p.profileSha256&&!p.localPlayerId)){const observation=profiles.find(o=>CatalogueObservationSchema.parse(o).source.endpoint===`/players/${p.accountId}`);
  const review=profileReview(observation,p.accountId,reviewedAt);if(review.source.payloadSha256!==p.profileSha256)throw new Error('catalogue_source_binding');reviews.push(review);
 }
 return reviews;
}
export function catalogueDirectoryCandidates(input:unknown,query:string):RosterCatalogueCandidate[]{
 const rows=TeamDirectorySchema.parse(payload(input,'/teams').raw),q=query.trim().toLowerCase();
 return rows.filter(p=>p.name?.trim()&&(p.team_id===q||p.name.toLowerCase().includes(q)||p.tag?.toLowerCase().includes(q)))
  .sort((a,b)=>Number(b.team_id===q)-Number(a.team_id===q)||(a.name??'').localeCompare(b.name??''))
  .slice(0,25).map(p=>({id:p.team_id,name:p.name!,teamId:null,teamName:null}));
}
export function catalogueTeamCandidate(input:unknown,id:string):RosterCatalogueCandidate|null{
 const t=TeamSchema.parse(payload(input,`/teams/${id}`).raw);if(t.team_id!==id)throw new Error('catalogue_source_binding');
 return t.name?.trim()?{id:t.team_id,name:t.name,teamId:null,teamName:null}:null;
}
const MapOrganizationsSource=MatchSchema.pick({
 match_id:true,start_time:true,duration:true,radiant_win:true,radiant_team_id:true,dire_team_id:true,radiant_team:true,dire_team:true
});

const MapSlots=z.object({players:z.array(z.object({
 player_slot:z.number().int().refine(n=>(n>=0&&n<=4)||(n>=128&&n<=132)),
 account_id:z.unknown().optional(),hero_id:z.unknown().optional(),name:z.unknown().optional(),personaname:z.unknown().optional()
})).max(10)});

// Missing accounts on the other side do not invalidate a complete five.
// Never infer a slot, nickname, role or player identity from array order.
export function mapFives(raw:unknown){
 const parsed=MapSlots.safeParse(raw);
 if(!parsed.success)return {};
 const label=(value:unknown)=>typeof value==='string'&&value.trim().length<=256?value.trim()||null:null;
 const slots=parsed.data.players.map(p=>{
  const account=MapSteam32Schema.safeParse(typeof p.account_id==='number'?String(p.account_id):p.account_id);
  const accountId=account.success?account.data:null;
  const heroId=typeof p.hero_id==='number'&&Number.isInteger(p.hero_id)&&p.hero_id>0&&p.hero_id<=2147483647?String(p.hero_id):null;
  return {slot:p.player_slot,accountId,heroId,name:label(p.name),persona:label(p.personaname)};
 });
 if(new Set(slots.map(p=>p.slot)).size!==slots.length)return {};
 const side=(first:number)=>{
  const members=slots.filter(p=>p.slot>=first&&p.slot<first+5).sort((a,b)=>a.slot-b.slot);
  if(members.length!==5||members.some(p=>!p.accountId||slots.some(o=>o.slot!==p.slot&&o.accountId===p.accountId)))return undefined;
  return members.map(({slot,...player})=>player);
 };
 return {radiant:side(0),dire:side(128)};
}

export function catalogueMapOrganizations(input:unknown,mapId:string,includePlayers=false){
 const {raw,observation}=payload(input,`/matches/${mapId}`);
 const match=MapOrganizationsSource.parse(raw);
 if(match.match_id!==mapId)throw new Error('catalogue_source_binding');
 const {fetchedAt,payloadSha256}=observation.source;
 const base={mapId,source:{provider:'opendota',fetchedAt,payloadSha256}};
 if(!match.start_time||!match.duration||typeof match.radiant_win!=='boolean'||
    match.start_time+match.duration>Date.parse(fetchedAt)/1000){
  return TournamentMapOrganizationsSchema.parse({...base,status:'incomplete',sides:[]});
 }
 function organization(topId:typeof match.radiant_team_id,team:typeof match.radiant_team){
  if(topId&&team?.team_id&&topId!==team.team_id)throw new Error('catalogue_map_team_conflict');
  return {externalTeamId:topId??team?.team_id??null,name:team?.name?.trim()||null};
 }
 const radiant=organization(match.radiant_team_id,match.radiant_team);
 const dire=organization(match.dire_team_id,match.dire_team);
 if(radiant.externalTeamId&&radiant.externalTeamId===dire.externalTeamId)throw new Error('catalogue_map_team_conflict');
 const fives=includePlayers?mapFives(raw):{};
 return TournamentMapOrganizationsSchema.parse({...base,status:'ready',startedAt:new Date(match.start_time*1000).toISOString(),
  sides:[{side:'radiant',...radiant,...(fives.radiant?{players:fives.radiant}:{})},
    {side:'dire',...dire,...(fives.dire?{players:fives.dire}:{})}]});
}
/** Organization metadata is optional for verified, explicitly selected player accounts. */
export function prepareRosterAccounts(registryInput:unknown,accountIds:string[],reviewedAt:string){
 const registry=payload(registryInput,'/proPlayers'),rows=ProPlayersSchema.parse(registry.raw);
 if(accountIds.length!==5||new Set(accountIds).size!==5)throw new Error('catalogue_selection_invalid');
 const accounts=accountIds.map(id=>{const p=rows.find(r=>r.account_id===id);if(!p?.steamid)throw new Error('catalogue_account_missing');return {accountId:id,steam64:p.steamid,alias:(p.name?.trim()||p.personaname?.trim()||`ID ${id}`).slice(0,120)};});
 return ReviewedCurrentAccountsSchema.parse({schemaVersion:1,policyVersion:'reviewed-current-accounts-v1',reviewedAt,
  source:{reportSha256:sha(JSON.stringify({registry:registry.observation,accountIds})),payloadSha256:registry.observation.source.payloadSha256,url:'https://api.opendota.com/api/proPlayers',
   knownAt:registry.observation.source.fetchedAt,fetchedAt:registry.observation.source.fetchedAt},accounts});
}
/** Explicit owner selection; nicknames are labels, never an identity join. */
export function prepareRosterCatalogueSelection(registryInput:unknown,teamInput:unknown,accountIds:string[],reviewedAt:string){
 const registry=payload(registryInput,'/proPlayers'),teamObservation=CatalogueObservationSchema.parse(teamInput);
 const t=TeamSchema.parse(JSON.parse(teamObservation.rawBody));payload(teamObservation,`/teams/${t.team_id}`);
 const rows=ProPlayersSchema.parse(registry.raw);
 if(accountIds.length!==5||new Set(accountIds).size!==5||!t.name?.trim())throw new Error('catalogue_selection_invalid');
 const accounts=accountIds.map(id=>{const p=rows.find(r=>r.account_id===id);if(!p?.steamid)throw new Error('catalogue_account_missing');
  return {accountId:id,steam64:p.steamid,alias:(p.name??p.personaname??`ID ${id}`).slice(0,120)};});
 return ReviewedCurrentCatalogueSchema.parse({schemaVersion:1,policyVersion:'reviewed-current-catalogue-v1',reviewedAt,
  source:{reportSha256:sha(JSON.stringify({registry:registry.observation,team:teamObservation,accountIds})),payloadSha256:registry.observation.source.payloadSha256,
   url:'https://api.opendota.com/api/proPlayers',knownAt:registry.observation.source.fetchedAt,fetchedAt:registry.observation.source.fetchedAt},accounts,
  teams:[{teamId:t.team_id,name:t.name,tag:t.tag??null,source:teamObservation.source}]});
}
