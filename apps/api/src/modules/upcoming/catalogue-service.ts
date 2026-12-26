import {readAccountFivePreparation} from './account-five-preparation.js';
import {randomUUID,createHash} from 'node:crypto';
import {accountFiveHistory,readFiveParticipation} from './account-five-history.js';
import type {AccountRoleService} from './account-role-service.js';
import {readSharedAccountRoles} from './account-role-shared.js';
import {automaticAccountRoles} from './account-role-application.js';
import {AccountFiveConflict} from './account-five-store.js';
import {AccountFiveSchema,AccountFiveWriteSchema,ResolvedAccountFiveSchema,type AccountFiveWrite,type AccountFiveRolesWrite} from './account-five-contract.js';
import {readAccountFive,replayAccountFive,saveAccountFive,saveAccountFiveRoles,withAccountFiveAuthority} from './account-five-store.js';
import {configuredScheduleAuthority,withScheduleAuthority} from '@dota/db';
import {rosterOverlaps,type TournamentReviewMap} from '@dota/contracts';
import {parseReviewList,readRecentFives,readRecentLeagues,sharedSteamSnapshot,steamScope} from './recent-fives.js';
import type {SteamAliasClient} from '@dota/ingestion';
import {professionalNames,playerIdSource} from './liquipedia-player-ids.js';
import {sql,IdentityProvisioner,IdentityProvisionError,RosterCatalogueRepository,RosterCatalogueError,RoleProfileRepository,PlayerCatalogueRepository,type Db,type HistoryTeam} from '@dota/db';
import {cataloguePlayerDirectory,catalogueDirectoryCandidates,catalogueTeamCandidate,catalogueMapOrganizations,catalogueAccountQuery,catalogueProfileCandidate,prepareRosterReviews,CatalogueObservationSchema,createProviderRuntime,
 OpenDotaTeamDirectoryClient,OpenDotaPlayerSearchClient,discoveryKey,discoveryQuery,discoveryCandidates,rankPlayerCandidatesByHistory,PostgresProviderBudget,type CatalogueObservation} from '@dota/ingestion';
import {CatalogIdSchema,RosterCatalogueStateSchema,RosterCatalogueSearchResultSchema,RosterCataloguePreparedSchema,type ExpectedTeam,type RosterCatalogueApply,type RosterCataloguePrepared,type RosterCatalogueState,type TournamentHistoryComparison} from '@dota/contracts';
import {UpcomingService} from './service.js';
import type {SharedCatalogueSearch} from './shared-catalogue.js';
import {generalRoles,matchesGeneral,GeneralError,type GeneralLineups} from '../lineup-sync/general.js';
import {InboxSchema,InboxEditorSchema,type CombinedReview} from './inbox-contract.js';
import {entrantOverlap} from './preparation-preview.js';
import {stageReceipt,verifyStageAccounts} from './stage-account-proof.js';
import type {SharedOwnerRoles} from '../lineup-sync/shared-roles.js';
import {reviewedStageOrganization} from './reviewed-stage-organizations.js';
import {mergePlayerSuggestions,recentMapNameCandidates,rosterNameCandidates} from './roster-name-candidates.js';
import {readRosterRegistry} from '../catalog/roster-context-source.js';
import {LineupTemplateRepository} from '../catalog/lineup-templates-repository.js';
import {templateMatchesPlayers,TournamentTeamRolesPreparationSchema,type TournamentTeamRolesPreparation} from '../catalog/lineup-templates-contract.js';
import {AutomaticLineupRoles} from '../catalog/automatic-lineup-roles.js';
import {readAccountEvidence} from './account-evidence.js';
import type {RosterCatalogueBinding} from '@dota/contracts';
export type CatalogueProvider=(key:string,query?:string)=>Promise<unknown>;
type TournamentTeam={tournamentId:string;teamId:string};
type Scope=string|TournamentTeam;
export async function readTournamentReviewList(db:Db,tournamentId:string){
 const rows=(await sql<{body:string;digest:string;league_id:string;checked:Date}>
  `SELECT body,digest,league_id,checked FROM tournament_maps.available WHERE stage=${tournamentId} LIMIT 2`.execute(db)).rows;
 const [r]=rows;
 if(!r)return null;
 if(rows.length!==1)throw Error('invalid_cache');
 return parseReviewList(r,tournamentId);
}
type ReviewRequest=RosterCatalogueApply&{review?:Omit<CombinedReview,'catalogue'>&{tournamentId:string}};
type HistoryLink={providerPlayerId:string;accountId:string;localPlayerId:string};
function linkedRosterAccounts(players:RosterCataloguePrepared['teams'][number]['players']){
 return players.flatMap(p=>{
  const candidate=p.candidates[0];
  return p.status==='linked'&&!p.stageConfirmation&&candidate?.localPlayerId?[{providerPlayerId:p.providerPlayerId,accountId:candidate.id,localPlayerId:candidate.localPlayerId,linkToken:p.linkToken}]:[];
 });
}
function overlapsOtherEntrant(teams:ExpectedTeam[],teamId:string,links:Pick<HistoryLink,'providerPlayerId'>[]){
 return teams.some(other=>other.providerTeamId!==teamId&&other.players.some(p=>links.some(r=>r.providerPlayerId===p.providerPlayerId)));
}
// A manual choice for these exact source bytes survives rereads. An older
// or inferred five remains in history, but cannot resolve a new conflict.
function requireOwnerReview(binding:RosterCatalogueBinding|null,sha:string){
 if(binding&&(binding.source.selectionBasis||binding.source.rosterSha256!==sha))binding.usable=false;
}
export class AccountRolesUnavailable extends Error{}
export class RosterCatalogueService{
 readonly repository:RosterCatalogueRepository;
 private readonly pending=new Map<string,Promise<CatalogueObservation>>();
 constructor(private readonly db:Db,private readonly upcoming:UpcomingService,private readonly provider:CatalogueProvider,
  private readonly automaticRoles=new AutomaticLineupRoles(db),private readonly shared?:SharedCatalogueSearch,
  private readonly sharedOwnerRoles?:SharedOwnerRoles,private readonly direct?:GeneralLineups,
  private readonly steam?:SteamAliasClient,
  private readonly rolesForReview?:Pick<import('../catalog/role-profile-service.js').RoleProfileService,'recentProfiles'>,
  private readonly accountRoles?:AccountRoleService){this.repository=new RosterCatalogueRepository(db);}
 /** Shared cached registry refresh for descriptive cards; no match or identity writes. */
 async refreshRegistry(){return this.source('registry');}
 async resolveAccountFive(scope:TournamentTeam,revision:number,automaticRoles=false){
  const {current}=await this.accountFive(scope);
  if(!current||current.revision!==revision)throw new RosterCatalogueError('conflict');
  // Only an explicitly opted-in current preparation can use provider-estimated roles.
  // Old clients and historical owner snapshots keep their original response semantics.
  const automaticRoleReport=automaticRoles&&!current.roles
   ?await withAccountFiveAuthority(this.db,db=>readSharedAccountRoles(db,current)):null;
  const roles=current.roles??(automaticRoleReport?automaticAccountRoles(current.players.map(p=>p.accountId),revision,automaticRoleReport):null);
  if(automaticRoles&&!roles)throw new AccountRolesUnavailable();
  const {opponents}=await this.context(scope),name=opponents.find(t=>t.providerTeamId===scope.teamId)?.name;
  if(!name)throw new RosterCatalogueError('source_unavailable');
  const provisioner=new IdentityProvisioner(this.db),selected:Parameters<typeof prepareRosterReviews>[2]=[],profiles:CatalogueObservation[]=[];
  for(const p of current.players){
   const search=await this.search(scope,'players',p.accountId),card=search.items.find(c=>c.id===p.accountId&&!c.discovery);
   if(!card)throw new RosterCatalogueError('source_unavailable');
   selected.push({accountId:p.accountId,localPlayerId:card.localPlayerId,profileSha256:card.profileSha256});
   if(!card.localPlayerId&&card.profileSha256)profiles.push(await this.source('player:'+p.accountId));
  }
  const registry=selected.some(p=>!p.localPlayerId&&!p.profileSha256)?await this.source('registry'):null;
  const reviews=prepareRosterReviews(registry,null,selected,profiles,new Date().toISOString()),appliedRows:Awaited<ReturnType<IdentityProvisioner['preview']>>['rows']=[];
  for(const review of reviews)for(let attempt=0;attempt<3;attempt++){
   const plan=await provisioner.preview(review);
   if(plan.status==='blocked')throw new RosterCatalogueError('conflict');
   try{appliedRows.push(...(await provisioner.apply(review,plan.fingerprint)).planAfter.rows);break;}
   catch(e){
    // Both sides may provision simultaneously. Revalidate identical source evidence,
    // but never retry identity conflicts or weaken the provisioner's fingerprint check.
    if(e instanceof IdentityProvisionError&&e.code==='identity_plan_stale'&&attempt<2)continue;
    if(e instanceof IdentityProvisionError)throw new RosterCatalogueError('conflict');throw e;
   }
  }
  const players=current.players.map(p=>{const playerId=selected.find(r=>r.accountId===p.accountId)?.localPlayerId??appliedRows.find(r=>r.accountId===p.accountId)?.playerId;
   if(!playerId)throw new RosterCatalogueError('source_unavailable');return {accountId:p.accountId,playerId,name:p.name};});
  const team=await this.repository.pandaTeam(scope.teamId,name,{fetchedAt:current.recordedAt,payloadSha256:current.rosterSha256});
  if(automaticRoleReport){
   const latest=await withAccountFiveAuthority(this.db,db=>readSharedAccountRoles(db,current));
   if(JSON.stringify(latest)!==JSON.stringify(automaticRoleReport))throw new RosterCatalogueError('conflict');
  }
  if((await this.accountFive(scope)).current?.revision!==revision)throw new RosterCatalogueError('conflict');
  return ResolvedAccountFiveSchema.parse({revision,teamId:team.id,teamName:team.name,recordedAt:current.recordedAt,players,
   ...(roles?{roles}:{}),...(automaticRoleReport?{automaticRoleReport}:{})});
 }
 async confirmAccountFiveRoles(scope:TournamentTeam,input:AccountFiveRolesWrite){
  return {current:await withAccountFiveAuthority(this.db,db=>saveAccountFiveRoles(db,scope,input))};
 }
 async accountRoleSuggestions(scope:TournamentTeam,revision:number,archive?:Db){
  const {current}=await this.accountFive(scope);
  if(!current||current.revision!==revision)throw new AccountFiveConflict();
  const shared=await withAccountFiveAuthority(this.db,db=>readSharedAccountRoles(db,current));
  if(!shared&&!this.accountRoles)throw Error('role_source_unavailable');
  const report=shared??await this.accountRoles!.report(current,archive);
  if((await this.accountFive(scope)).current?.revision!==revision)throw new AccountFiveConflict();
  return report;
 }
 async accountFive(scope:TournamentTeam){
  // Reading an existing choice must not need a fresh provider response.
  return {current:await withAccountFiveAuthority(this.db,db=>readAccountFive(db,scope))};
 }
 async accountFiveHistory(scope:TournamentTeam,revision:number,archive?:Db){
  return withAccountFiveAuthority(this.db,async authority=>{
   const current=await readAccountFive(authority,scope);
   if(!current||current.revision!==revision)throw new AccountFiveConflict();
   const report=await accountFiveHistory(current,archive,async(accounts,at)=>{
    const url=configuredScheduleAuthority(this.db);
    if(!url)throw Error('source_unavailable');
    return withScheduleAuthority(url,remote=>remote.transaction().execute(async tx=>{
     await sql`SET TRANSACTION READ ONLY`.execute(tx);
     await sql`SET LOCAL statement_timeout='5s'`.execute(tx);
     return readFiveParticipation(tx,accounts,at);
    }));
   });
   // Same transport, separate statements: see a concurrent owner revision without a second SSH handshake.
   if((await readAccountFive(authority,scope))?.revision!==revision)throw new AccountFiveConflict();
   return report;
  });
 }
 async selectAccountFive(owner:string,scope:TournamentTeam,input:AccountFiveWrite){
  input=AccountFiveWriteSchema.parse(input);
  const replay=await withAccountFiveAuthority(this.db,db=>replayAccountFive(db,scope,input));
  if(replay)return {current:replay};
  const {rosters}=await this.context(scope);
  if(rosters?.status!=='ready'||rosters.snapshot?.source.payloadSha256!==input.rosterSha256)throw new RosterCatalogueError('source_changed');
  const prepared=await this.prepareTournamentTeam(owner,scope,true);
  const five=prepared.recentFives?.find(f=>f.map.mapId===input.mapId&&f.side===input.side&&f.map.source.payloadSha256===input.mapSha256);
  const side=five?.map.sides.find(s=>s.side===input.side);
  if(prepared.rosterSha256!==input.rosterSha256||!five||five.map.status!=='ready'||!side?.players||!side.externalTeamId||five.count<2)throw new RosterCatalogueError('source_changed');
  const now=new Date().toISOString();
  if(five.map.startedAt>=now||five.map.source.fetchedAt>now)throw new RosterCatalogueError('invalid');
  const players=[];
  for(const p of side.players){
   const profile=await this.search(scope,'players',p.accountId);
   const card=profile.items.find(c=>c.id===p.accountId&&!c.discovery);
   if(!card)throw new RosterCatalogueError('source_unavailable');
   players.push({accountId:p.accountId,name:card.name||p.name||p.persona||p.accountId,
    profile:{source:profile.source,endpoint:profile.sourceEndpoint,fetchedAt:profile.fetchedAt,sha256:profile.payloadSha256}});
  }
  // Source bytes must still be current after profile lookup. No provider player links are written.
  const fresh=await this.context(scope);
  if(fresh.rosters?.status!=='ready'||fresh.rosters.snapshot?.source.payloadSha256!==input.rosterSha256)throw new RosterCatalogueError('source_changed');
  const selection=AccountFiveSchema.omit({revision:true,recordedAt:true}).parse({tournamentId:scope.tournamentId,providerTeamId:scope.teamId,
   rosterSha256:input.rosterSha256,basis:'owner_selected_map_participants',players,
   map:{id:input.mapId,provider:five.map.source.provider,side:input.side,teamId:side.externalTeamId,startedAt:five.map.startedAt,fetchedAt:five.map.source.fetchedAt,sha256:input.mapSha256}});
  return {current:await withAccountFiveAuthority(this.db,db=>saveAccountFive(db,scope,input,selection))};
 }
 async inbox(owner:string,includeChecks=false){
   if(!this.direct)throw new GeneralError(false);
   const [rows,options]=await Promise.all([this.direct.pendingTeams(),this.upcoming.tournaments()]);
   const waiting=new Set<string>(),issues=[],automaticReady=[];
   const checks=[];
   let pendingChecks=0;
   for(const row of rows){
     if(row.failure||!row.checked||!row.providerTeamId){waiting.add(row.tournamentId);continue;}
     if(row.changed){pendingChecks++;continue;}
     if(includeChecks&&row.stageCheck&&row.status)checks.push({tournamentId:row.tournamentId,providerTeamId:row.providerTeamId,
       stageCheck:row.stageCheck,status:row.status,reasons:row.reasons??[],checkedAt:row.checked.toISOString()});
     const option=options.find(t=>t.id===row.tournamentId);
     if(row.status==='ready'){
      if(row.accountPreparation?.basis==='statistical')automaticReady.push({tournamentId:row.tournamentId,label:option?.label??'Этап '+row.tournamentId,
       providerTeamId:row.providerTeamId,name:option?.opponents.find(t=>t.providerTeamId===row.providerTeamId)?.name??null,preparation:row.accountPreparation});
      continue;
     }
     issues.push({tournamentId:row.tournamentId,label:option?.label??'Этап '+row.tournamentId,
       providerTeamId:row.providerTeamId,name:option?.opponents.find(t=>t.providerTeamId===row.providerTeamId)?.name??null,
       checkedAt:row.checked.toISOString(),reasons:row.reasons??[]});
   }
   const missing=[...issues,...automaticReady].filter(i=>!i.name);
   if(missing.length){
    // Display labels only. No provider lookup or identity resolution from a name.
    const labels=await sql<{stage:string;team:string;name:string|null}>`
      SELECT stage,team,coalesce(entrant->>'name',local.name,b.binding->>'teamName') AS name
      FROM unnest(${missing.map(i=>i.tournamentId)}::text[],${missing.map(i=>i.providerTeamId)}::text[]) u(stage,team)
      LEFT JOIN upcoming_source_cache c ON c.cache_key='tournament:'||stage
      LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c.payload->'data')='array'
        THEN c.payload->'data' ELSE '[]'::jsonb END) entrant ON entrant->>'providerTeamId'=team
      LEFT JOIN provider_team_catalogue p ON p.provider='pandascore' AND p.external_team_id=team::bigint
      LEFT JOIN teams local ON local.id=p.team_id
      LEFT JOIN LATERAL (SELECT binding FROM expected_roster_catalogue_bindings
        WHERE owner_user_id=${owner}::uuid AND provider_team_id=team::bigint ORDER BY revision DESC LIMIT 1) b ON true`.execute(this.db);
    for(const i of missing)i.name=labels.rows.find(r=>r.stage===i.tournamentId&&r.team===i.providerTeamId)?.name??null;
   }
   return InboxSchema.parse({checkedAt:new Date().toISOString(),activeStages:new Set(rows.map(r=>r.tournamentId)).size,
     waitingStages:waiting.size,pendingChecks,issues,automaticReady,...(includeChecks?{checks}:{})});
 }
 private async tournamentSource(scope:TournamentTeam){
   const cached=await this.upcoming.tournament(scope.tournamentId);
   if(cached||!this.direct)return cached;
   // An explicitly watched stage may not yet have a scheduled pairing.
   const rows=await this.direct.pendingTeams();
   return rows.some(r=>r.tournamentId===scope.tournamentId&&r.providerTeamId===scope.teamId&&!r.failure)
     ?this.upcoming.cachedPreparationTournament(scope.tournamentId):null;
 }
 async savedStageRoleRevision(owner:string,requestId:string,binding:RosterCatalogueBinding){
   // A retry can arrive after a later edit. Only the original immutable write identifies these roles.
   const scope={tournamentId:binding.source.tournamentId,providerTeamId:binding.providerTeamId,bindingRevision:binding.revision};
   const {rows}=await sql<{revision:number}>`SELECT revision FROM owner_lineup_templates
     WHERE owner_user_id=${owner}::uuid AND team_id=${binding.teamId}::bigint AND request_id=${requestId}::uuid
       AND request->'scope'=${JSON.stringify(scope)}::jsonb`.execute(this.db);
   return rows[0]?.revision;
 }
 async openInboxTeam(owner:string,scope:TournamentTeam){
   let roster=await this.tournamentSource(scope);
   if(!roster)throw new RosterCatalogueError('source_unavailable');
   if(roster.status!=='ready'&&!roster.refreshing&&!roster.retryAt)
     roster=await this.upcoming.refreshTournamentForPreparation(scope.tournamentId);
   const source=roster.snapshot,entrant=source?.data.find(t=>t.providerTeamId===scope.teamId);
   if(!source||roster.status!=='ready'||!entrant)throw new RosterCatalogueError('source_changed');
   const team=await this.prepareTournamentTeam(owner,scope,true);
   if(team.rosterSha256!==source.source.payloadSha256)throw new RosterCatalogueError('source_changed');
   const templates=new LineupTemplateRepository(this.db);
   const general=team.binding?await templates.current(team.binding.teamId):null;
   // A changed registration hides the old roles, but replacing them still requires their revision.
   if(team.binding&&!team.binding.usable){
    const previous=await templates.current(team.binding.teamId,{tournamentId:scope.tournamentId,
      providerTeamId:scope.teamId,bindingRevision:team.binding.revision});
    if(previous)team.roleRevision=previous.revision;
   }
   return InboxEditorSchema.parse({name:entrant.name,fetchedAt:source.source.fetchedAt,
     team:{...team,generalRoleRevision:general?.revision??0}});
 }
 private async context(scope:Scope){
  if(typeof scope!=='string'){
   const rosters=await this.tournamentSource(scope);
   if(!rosters?.snapshot)throw new RosterCatalogueError('source_unavailable');
   const team=rosters.snapshot.data.find(t=>t.providerTeamId===scope.teamId);
   if(!team)throw new RosterCatalogueError('invalid');
   return {tournamentId:scope.tournamentId,opponents:[team],rosters};
  }
  const match=await this.upcoming.findMatch(scope);
  if(!match||match.opponents.length!==2||!['not_started','running'].includes(match.status)||match.status==='not_started'&&match.scheduledAt!==null&&match.scheduledAt<=new Date().toISOString())throw new RosterCatalogueError('invalid');
  const tournamentId=match.tournament.providerTournamentId;
  return {tournamentId,opponents:match.opponents,rosters:await this.upcoming.tournament(tournamentId)};
 }
 private async currentBinding(owner:string,teamId:string,players:ExpectedTeam['players'],tournamentId?:string){
   const binding=(tournamentId?await this.repository.latest(owner,teamId,tournamentId):null)??await this.repository.latest(owner,teamId);
   if(binding)binding.usable=binding.usable&&binding.players.every(p=>players.some(r=>r.providerPlayerId===p.providerPlayerId));
   return binding;
 }
 private async sharedState(teamId:string,binding:RosterCatalogueBinding|null,edit=false){
   if(!this.direct)return {};
   const head=await this.direct.current(teamId,edit);
   const different=head&&!binding?.source.tournamentId&&(!binding||!matchesGeneral(binding.players,head));
   if(different&&binding)binding.usable=false;
   return {sharedRevision:head?.revision??0,sharedAccounts:different?head.accounts:undefined};
 }
 private async teamState(owner:string,t:Pick<ExpectedTeam,'providerTeamId'|'name'>,players:ExpectedTeam['players'],tournamentId?:string){
   const binding=await this.currentBinding(owner,t.providerTeamId,players,tournamentId);
   const linkedPlayers=await Promise.all(players.map(async p=>({...p,linkToken:(await new PlayerCatalogueRepository(this.db).link(owner,p.providerPlayerId)).token})));
   return {...t,players:linkedPlayers,binding,...await this.sharedState(t.providerTeamId,binding,true)};
 }
 async state(owner:string,matchId:string){const {opponents,rosters,tournamentId}=await this.context(matchId);
  const teams=await Promise.all(opponents.map(async t=>{
   const snapshot=rosters?.snapshot,entry=snapshot?.data.find(r=>r.providerTeamId===t.providerTeamId);
   const state=await this.teamState(owner,t,entry?.players??[],tournamentId);
   if(!snapshot||!entry||!rosterOverlaps(snapshot.data,entry).length)return state;
   requireOwnerReview(state.binding,snapshot.source.payloadSha256);
   return {...state,entrantConflict:true};
  }));
  return RosterCatalogueStateSchema.parse({matchId,rosterSha256:rosters?.snapshot?.source.payloadSha256??null,rosterFetchedAt:rosters?.snapshot?.source.fetchedAt??null,teams});
 }
 private source(key:string,query?:string):Promise<CatalogueObservation>{const pending=this.pending.get(key);if(pending)return pending;
  const operation=this.readSource(key,query).finally(()=>{this.pending.delete(key);});this.pending.set(key,operation);return operation;}
 private async readSource(key:string,query?:string):Promise<CatalogueObservation>{const cached=await this.repository.cached(key);
  if(cached?.fresh){try{const observation=CatalogueObservationSchema.parse(cached.observation);if(key==='registry')readRosterRegistry(observation,new Date().toISOString());return observation;}
   catch{throw new RosterCatalogueError('source_unavailable');}}
  const lease=await this.repository.claim(key);if(!lease){const ready=await this.repository.cached(key);if(ready?.fresh)return CatalogueObservationSchema.parse(ready.observation);throw new RosterCatalogueError('source_unavailable');}
  try{const observation=CatalogueObservationSchema.parse(await this.provider(key,query));let ttlMinutes:1|60=60;
   // Validate raw hash and registry/account structure before caching or exposing candidates.
   if(key==='registry')readRosterRegistry(observation,new Date().toISOString());
   else if(key==='directory')catalogueDirectoryCandidates(observation,'');
   else if(key.startsWith('search:'))discoveryCandidates(observation,query!);
   else if(key.startsWith('player:'))catalogueProfileCandidate(observation,key.slice(7));
   else if(key.startsWith('map:')){
    if(catalogueMapOrganizations(observation,key.slice(4)).status==='incomplete')ttlMinutes=1;
   }else catalogueTeamCandidate(observation,key.slice(5));
   await this.repository.publish(key,lease,observation,ttlMinutes);return observation;
  }catch{await this.repository.fail(key,lease);throw new RosterCatalogueError('source_unavailable');}
 }
 private async playerDirectory(){
  const registry=await this.source('registry');
  return {registry,find:cataloguePlayerDirectory(registry)};
 }
 private async players(query:string,external=true,exactFirst=false,load=()=>this.playerDirectory()){
  if(!query.trim())return RosterCatalogueSearchResultSchema.parse({items:[],source:'local',fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update('[]').digest('hex'),registrySha256:null});
  // Provider roster names, including numeric nicknames, are never numeric account queries.
  const local=new PlayerCatalogueRepository(this.db),account=exactFirst?null:catalogueAccountQuery(query);
  const cards=await local.search(account??query);
  const localItems=account?cards.filter(p=>p.id===account):cards;
  const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  if(account&&localItems.length)return RosterCatalogueSearchResultSchema.parse({items:localItems,source:'local',
   fetchedAt:new Date().toISOString(),payloadSha256:digest(localItems),registrySha256:null});
  // Explicit local searches can consult a fresh registry without triggering a cold HTTP lookup.
  const cachedOnly=!exactFirst&&localItems.length>0;
  const directory=cachedOnly&&!(await this.repository.cached('registry'))?.fresh?null:await load().catch(()=>null);
  const registry=directory?.registry;
  const discovered=directory?.find(account??query,!!account)??[];
  if(account&&!discovered.length){const profile=await this.source('player:'+account);
   return RosterCatalogueSearchResultSchema.parse({items:[catalogueProfileCandidate(profile,account)],source:'opendota',sourceEndpoint:profile.source.endpoint,
    fetchedAt:profile.source.fetchedAt,payloadSha256:profile.source.payloadSha256,registrySha256:registry?.source.payloadSha256??null});}
  const shared=account?null:await this.shared?.search('players',query);
  const hints=account?[]:professionalNames.suggestions(query);
  const items=mergePlayerSuggestions([...localItems,...discovered,...(shared?.items??[])],query,exactFirst,hints);
  if(items.length){
   const hasLocal=items.some(p=>p.localPlayerId),hasShared=items.some(p=>p.discovery);
   const hasRegistry=items.some(p=>!p.localPlayerId&&!p.discovery);
   const warning=registry?{}:{warning:'source_unavailable'};
   const hasDirectory=items.some(p=>p.liquipedia);
   if(hasDirectory&&items.every(p=>p.liquipedia&&p.discovery)&&!shared?.items.length)
    return RosterCatalogueSearchResultSchema.parse({items,source:'liquipedia',sourceEndpoint:playerIdSource,
     fetchedAt:professionalNames.checkedAt,payloadSha256:professionalNames.sha256,registrySha256:null,...warning});
   if(!hasDirectory&&hasShared&&!hasLocal&&!hasRegistry)return RosterCatalogueSearchResultSchema.parse({...shared,items,...warning});
   if(registry&&!hasDirectory&&!hasShared&&!hasLocal)return RosterCatalogueSearchResultSchema.parse({items,source:'opendota',
    registrySha256:registry.source.payloadSha256,sourceEndpoint:registry.source.endpoint,
    fetchedAt:registry.source.fetchedAt,payloadSha256:registry.source.payloadSha256});
   return RosterCatalogueSearchResultSchema.parse({items,source:hasDirectory||hasShared||hasRegistry?'combined':'local',
    registrySha256:hasRegistry?registry?.source.payloadSha256:null,fetchedAt:new Date().toISOString(),
    payloadSha256:digest(items),...warning});
  }
  let observation=registry,results=items,unavailable=!registry,searchCompleted=false;
  if(!results.length&&!account&&query.trim().length>=2&&!query.includes('://'))try{
   const cached=external?null:await this.repository.cached(discoveryKey(query));
   if(external||cached?.fresh){
    observation=external?await this.source(discoveryKey(query),discoveryQuery(query)):CatalogueObservationSchema.parse(cached!.observation);
    const found=discoveryCandidates(observation,query);
    results=rankPlayerCandidatesByHistory(exactFirst?rosterNameCandidates(found,query):found,query);
    searchCompleted=true;unavailable=false;
   }
  }catch{unavailable=true;}
  const now=new Date().toISOString();
  return RosterCatalogueSearchResultSchema.parse({items:results,source:observation?'opendota':'local',sourceEndpoint:observation?.source.endpoint,
   fetchedAt:observation?.source.fetchedAt??now,payloadSha256:observation?.source.payloadSha256??createHash('sha256').update('[]').digest('hex'),registrySha256:registry?.source.payloadSha256??null,
   ...(unavailable?{warning:'source_unavailable'}:!external&&!searchCompleted&&!results.length?{warning:'external_search_deferred'}:{})});
 }
 async prepare(owner:string,matchId:string,externalSearch=true){
  const state=await this.state(owner,matchId);
  return RosterCataloguePreparedSchema.parse({matchId,rosterSha256:state.rosterSha256,...await this.prepareTeams(owner,state.teams,externalSearch)});
 }
 private async prepareTeams(owner:string,teams:RosterCatalogueState['teams'],externalSearch:boolean,searchNames=true){
  const local=new PlayerCatalogueRepository(this.db);
  const result:Pick<RosterCataloguePrepared,'registrySha256'|'preparedAt'|'teams'>={registrySha256:null,preparedAt:new Date().toISOString(),teams:[]};
  // Bounded cold lookup: at most three distinct external name searches per preparation.
  let external=externalSearch?3:0;
  let directory:ReturnType<typeof this.playerDirectory>|undefined;
  const load=()=>directory??=this.playerDirectory();
  for(const team of teams){const prepared:RosterCataloguePrepared['teams'][number]={providerTeamId:team.providerTeamId,players:[]};
   for(const p of team.players){const link=await local.link(owner,p.providerPlayerId),cards=await local.cards(link.rows.map(r=>r.playerId));
    if(link.rows.length){const valid=link.rows.length===1&&cards.length===1&&cards[0]!.id===link.rows[0]!.accountId;
     prepared.players.push({...p,linkToken:link.token,status:valid?'linked':'conflict',candidates:cards});continue;}
    if(!searchNames)continue;
    let search;try{search=await this.players(p.name??'',external>0,true,load);}catch{prepared.players.push({...p,linkToken:link.token,status:'source_unavailable',candidates:[]});continue;}
    if(search.sourceEndpoint?.startsWith('/search')||search.warning==='source_unavailable')external--;
    if(search.registrySha256)result.registrySha256=search.registrySha256;
    prepared.players.push({...p,linkToken:link.token,status:search.items.length>1?'ambiguous':search.items.length===1?'suggested':search.warning==='source_unavailable'?'source_unavailable':'not_found',...(search.warning?{reason:search.warning}:{}),candidates:search.items});
   }result.teams.push(prepared);
  }
  return result;
 }
 private async savedRoles(owner:string,binding:RosterCatalogueBinding|null,tournamentId:string,prepare=true):Promise<Pick<TournamentTeamRolesPreparation,'roleReadiness'|'confirmedRoles'|'automaticRoles'|'roleRevision'|'generalRolesConfirmedAt'>>{
  if(!binding?.usable)return {};
  try{
   const repository=new LineupTemplateRepository(this.db);
   const template=await repository.current(binding.teamId,{tournamentId,providerTeamId:binding.providerTeamId,bindingRevision:binding.revision});
   const ids=binding.players.map(p=>p.playerId);
   if(template&&Date.parse(template.confirmedAt)>Date.now())return {roleReadiness:'unavailable'};
   if(templateMatchesPlayers(binding.teamId,ids,template))return {roleReadiness:'confirmed',confirmedRoles:template.lineup,roleRevision:template.revision};
   if(binding.players.every(p=>p.identityStatus==='verified')){
    const general=this.direct?generalRoles(binding,await this.direct.current(binding.providerTeamId)):
     this.sharedOwnerRoles?await this.sharedOwnerRoles.forBinding(binding):await repository.current(binding.teamId);
    if(general&&Date.parse(general.confirmedAt)<=Date.now()&&templateMatchesPlayers(binding.teamId,ids,{teamId:binding.teamId,lineup:general.lineup}))
     return {roleReadiness:'confirmed',confirmedRoles:general.lineup,generalRolesConfirmedAt:general.confirmedAt};
   }
   const automatic=prepare?await this.automaticRoles.prepare(owner,binding):await this.automaticRoles.forPlayers(binding.teamId,ids);
   if(automatic)return {roleReadiness:'automatic',automaticRoles:automatic};
   return {roleReadiness:template?'lineup_changed':'not_confirmed'};
  }catch{return {roleReadiness:'unavailable'};}
 }
 async steamProgress(scope:TournamentTeam,rosterSha256:string,ids:string[]){
  const {snapshot}=await this.upcoming.cachedPreparationTournament(scope.tournamentId);
  const team=snapshot?.data.find(t=>t.providerTeamId===scope.teamId);
  if(!team||snapshot?.source.payloadSha256!==rosterSha256)throw new RosterCatalogueError('source_changed');
  const url=configuredScheduleAuthority(this.db);
  if(!url)throw new RosterCatalogueError('source_unavailable');
  const update=await withScheduleAuthority(url,remote=>sharedSteamSnapshot(remote,steamScope(scope.tournamentId,team),
   ids,team.players.map(p=>p.name))).catch(()=>{throw new RosterCatalogueError('source_unavailable');});
  if(!update||update.progress.status==='ready'&&update.progress.accounts.length!==ids.length)
   throw new RosterCatalogueError('source_changed');
  return update;
 }
 async prepareTournamentTeam(owner:string,scope:TournamentTeam,editSaved=false){
  const {rosters}=await this.context(scope);
  if(!rosters?.snapshot || (editSaved && rosters.status!=='ready'))throw new RosterCatalogueError('source_changed');
  const team=rosters.snapshot.data.find(t=>t.providerTeamId===scope.teamId)!;
  // The write cursor spans all stages, even when the visible binding is older.
  const revision=await this.repository.revision(owner,scope.teamId);
  const state={...team,binding:await this.currentBinding(owner,scope.teamId,team.players,scope.tournamentId)};
  const rosterSha256=rosters.snapshot.source.payloadSha256;
  const conflict=rosterOverlaps(rosters.snapshot.data,team).length>0;
  if(conflict)requireOwnerReview(state.binding,rosterSha256);
  const savedStage=await this.repository.stageHistoryOrganization(owner,scope.tournamentId,scope.teamId);
  const proof=reviewedStageOrganization(scope.tournamentId,scope.teamId);
  const stageOrganization=savedStage??(proof?{...proof,decision:null}:undefined);
  const shared=await this.sharedState(scope.teamId,state.binding,editSaved);
  const accountPreparation=await withAccountFiveAuthority(this.db,db=>readAccountFivePreparation(db,scope));
  const base={providerTeamId:scope.teamId,rosterSha256,revision,registrySha256:null,players:[],binding:state.binding,stageOrganization,...shared,
   ...(accountPreparation?{accountPreparation}:{})};
  if(!editSaved&&accountPreparation){
   return TournamentTeamRolesPreparationSchema.parse({...base,binding:null,sharedAccounts:undefined,
    status:accountPreparation.status==='ready'?'ready':'review',accountPreparation});
  }
  if(rosters.status!=='ready'){
   const status=state.binding?.usable?'ready':team.players.length<5?'incomplete':'review';
   return TournamentTeamRolesPreparationSchema.parse({...base,status,...await this.savedRoles(owner,state.binding,scope.tournamentId,false)});
  }
  const local=new PlayerCatalogueRepository(this.db);
  const confirmed=await this.repository.historyOrganization(owner,scope.teamId);
  const explicit=state.binding?.source.team;
  const organizationId=savedStage?.externalTeamId??confirmed?.externalTeamId??(explicit?.provider==='opendota'?explicit.externalTeamId:null);
  const resolveHistory=async(links:HistoryLink[])=>{
   const overlaps=overlapsOtherEntrant(rosters.snapshot!.data,scope.teamId,links);
   const rejected=organizationId?[]:await this.repository.rejectedHistoryOrganizations(owner,scope.teamId);
   const candidate=!organizationId&&team.players.length===5&&!overlaps?
    await local.tournamentHistoryCandidate(team.name,links,rejected):null;
   const history=candidate??await local.resolveHistoryTeam(organizationId,team.name,[],rejected);
   const historyOrganization=confirmed??(candidate?{status:'suggested' as const,externalTeamId:candidate.externalTeamId,name:candidate.name,matchIds:candidate.matchIds}:undefined);
   return {history,historyOrganization,overlaps};
  };
  const compareHistory=async(history:HistoryTeam|null,links:HistoryLink[],alreadyChecked=false):Promise<TournamentHistoryComparison|null|undefined>=>{
   if(!history||(!organizationId&&!history.matchIds))return undefined;
   const latest=await local.latestHistoryFive(history);
   if(!latest)return null;
   const accounts=new Map(links.map(p=>[p.providerPlayerId,p.accountId]));
   if(!alreadyChecked){
    const remaining=team.players.filter(p=>!accounts.has(p.providerPlayerId));
    if(remaining.length){
     const {teams}=await this.prepareTeams(owner,[{...state,players:remaining}],false,false);
     for(const link of linkedRosterAccounts(teams[0]!.players))accounts.set(link.providerPlayerId,link.accountId);
    }
   }
   const played=new Set(latest.mapPlayers.map(p=>p.accountId));
   const counts=new Map<string,number>();
   for(const account of accounts.values())counts.set(account,(counts.get(account)??0)+1);
   const registration=team.players.map((p):TournamentHistoryComparison['registration'][number]=>{
    const linked=accounts.get(p.providerPlayerId);
    const accountId=linked&&counts.get(linked)===1?linked:null;
    return {...p,accountId,status:accountId?(played.has(accountId)?'played':'absent'):'unverified'};
   });
   return {...latest,externalTeamId:history.externalTeamId,teamName:history.name,registration};
  };
  if(state.binding?.usable&&!editSaved){
   const links=state.binding.players.map(p=>({...p,localPlayerId:p.playerId}));
   const {history,historyOrganization}=await resolveHistory(links);
   return TournamentTeamRolesPreparationSchema.parse({...base,status:'ready',historyOrganization,historyComparison:await compareHistory(history,links),
    ...await this.savedRoles(owner,state.binding,scope.tournamentId,!conflict)});
  }
  if(team.players.length<5){
   const {history,historyOrganization}=await resolveHistory([]);
   return TournamentTeamRolesPreparationSchema.parse({...base,status:'incomplete',historyOrganization,historyComparison:await compareHistory(history,[])});
  }
  const {teams,registrySha256}=await this.prepareTeams(owner,[state],false);
  const players=teams[0]!.players;
  const pairs=linkedRosterAccounts(players);
  const {history,historyOrganization,overlaps}=await resolveHistory(pairs);
  const agrees=!shared.sharedAccounts||shared.sharedAccounts.every(a=>pairs.some(p=>a.providerPlayerId===p.providerPlayerId&&a.accountId===p.accountId));
  if(!conflict&&agrees&&!editSaved&&!state.binding&&revision===0&&team.name?.trim()&&players.length===5&&pairs.length===5&&!overlaps&&new Set(pairs.map(p=>p.providerPlayerId)).size===5&&new Set(pairs.map(p=>p.accountId)).size===5){
   const historyComparison=await compareHistory(history,pairs,true);
   const binding=await this.apply(owner,scope,{providerTeamId:scope.teamId,teamId:scope.teamId,teamProvider:'pandascore',players:pairs,expectedRevision:0,
    rosterSha256,registrySha256:null,requestId:randomUUID(),confirmedByOwner:true},'previously_verified_player_links');
   return TournamentTeamRolesPreparationSchema.parse({...base,sharedAccounts:undefined,binding,revision:binding.revision,status:'ready',historyOrganization,historyComparison,
    ...await this.savedRoles(owner,binding,scope.tournamentId)});
  }
  // Only for the current registration. Never pass inferred links to the global catalogue writer above.
  const historyLinks:HistoryLink[]=[...pairs];
  const url=configuredScheduleAuthority(this.db);
  if(url&&!conflict&&!overlaps&&!state.binding&&!shared.sharedAccounts&&!shared.sharedRevision&&players.length===5&&
     pairs.length>=3&&pairs.length<5&&players.every(p=>p.status==='linked'||p.status==='suggested')){
   const receipt=await withScheduleAuthority(url,remote=>stageReceipt(remote,scope.tournamentId)).catch(()=>null);
   const anchors=pairs.map(p=>({providerPlayerId:p.providerPlayerId,playerId:p.localPlayerId,accountId:p.accountId}));
   const proof=receipt&&await verifyStageAccounts(this.db,owner,rosters.snapshot.data,scope.teamId,anchors,receipt,new Date().toISOString());
   if(proof&&(!organizationId||organizationId===proof.externalTeamId)&&
      (!stageOrganization||stageOrganization.externalTeamId===proof.externalTeamId)&&
      proof.accounts.every(a=>players.some(p=>p.providerPlayerId===a.providerPlayerId&&p.candidates.length===1&&
       p.candidates[0]!.id===a.accountId&&p.candidates[0]!.localPlayerId===a.playerId&&!p.candidates[0]!.discovery))&&
      !await entrantOverlap(this.db,owner,rosters.snapshot,scope.teamId,[...anchors,...proof.accounts])){
    for(const a of proof.accounts){
     historyLinks.push({...a,localPlayerId:a.playerId});
     const player=players.find(p=>p.providerPlayerId===a.providerPlayerId)!;
     player.status='linked';
     player.stageConfirmation={tournamentId:scope.tournamentId,checkedAt:proof.checkedAt,proofSha256:proof.sha256,
      mapIds:proof.maps.map(m=>m.mapId),days:proof.days};
     delete player.reason;
    }
   }
  }
  const historyComparison=await compareHistory(history,historyLinks,true);
  const linked=new Set(players.filter(p=>p.status==='linked').flatMap(p=>p.candidates.map(c=>c.id)));
  const lookup=players.some(p=>p.status!=='linked')?(id:string)=>this.source('player:'+id):undefined;
  const names=players.filter(p=>p.status!=='linked').map(p=>p.name);
  const [recentAccounts,recent]=await Promise.all([local.historyAccounts(history),
   readRecentFives(this.db,team.name,lookup,linked,names,this.steam,steamScope(scope.tournamentId,team),
    this.rolesForReview?.recentProfiles.bind(this.rolesForReview),players.filter(p=>p.status!=='linked'))]);
  for(const player of players){
   const hintsOnly=player.candidates.length>0&&player.candidates.every(c=>c.discovery&&c.liquipedia);
   if(!hintsOnly&&(player.candidates.length||!['not_found','source_unavailable'].includes(player.status)))continue;
   const options=recentMapNameCandidates(recentAccounts,player.name??'').filter(c=>!linked.has(c.id)).slice(0,25);
   if(options.length){
    player.candidates=hintsOnly?mergePlayerSuggestions(options,player.name??'',false,player.candidates):options;
    player.status=player.candidates.length===1?'suggested':'ambiguous';
    delete player.reason;
   }
  }
  return TournamentTeamRolesPreparationSchema.parse({...base,registrySha256,players,recentAccounts,...recent,
   status:state.binding?.usable?'ready':'review',historyOrganization,historyComparison,...await this.savedRoles(owner,state.binding,scope.tournamentId,false)});
 }
 async confirmTournamentOrganization(owner:string,scope:TournamentTeam,externalTeamId:string,rosterSha:string){
  const {rosters}=await this.context(scope);
  if(rosters?.status!=='ready'||rosters.snapshot?.source.payloadSha256!==rosterSha)throw new RosterCatalogueError('source_changed');
  const saved=await this.repository.historyOrganization(owner,scope.teamId);
  if(saved?.externalTeamId===externalTeamId)return saved;
  const team=rosters.snapshot.data.find(t=>t.providerTeamId===scope.teamId);
  if(saved||team?.players.length!==5)throw new RosterCatalogueError('conflict');
  const binding=await this.repository.latest(owner,scope.teamId);
  if(binding?.source.team?.provider==='opendota')throw new RosterCatalogueError('conflict');
  const local=new PlayerCatalogueRepository(this.db),links:HistoryLink[]=[];
  for(const p of team.players){
   const {rows}=await local.link(owner,p.providerPlayerId);
   if(rows.length===1)links.push({providerPlayerId:p.providerPlayerId,accountId:rows[0]!.accountId,localPlayerId:rows[0]!.playerId});
  }
  const cards=await local.cards(links.map(p=>p.localPlayerId));
  const verified=links.filter(p=>cards.some(c=>c.localPlayerId===p.localPlayerId&&c.id===p.accountId));
  if(overlapsOtherEntrant(rosters.snapshot.data,scope.teamId,verified))throw new RosterCatalogueError('conflict');
  const rejected=await this.repository.rejectedHistoryOrganizations(owner,scope.teamId);
  const current=await local.tournamentHistoryCandidate(team.name,verified,rejected);
  if(current?.externalTeamId!==externalTeamId||!current.matchIds)throw new RosterCatalogueError('conflict');
  return this.repository.confirmHistoryOrganization(owner,scope.teamId,scope.tournamentId,rosterSha,externalTeamId,{matchIds:current.matchIds});
 }
 async applyStageOrganization(owner:string,scope:TournamentTeam,body:{externalTeamId:string;evidenceSha256:string;rosterSha256:string;requestId:string}){
  const {rosters}=await this.context(scope);
  if(rosters?.status!=='ready'||rosters.snapshot?.source.payloadSha256!==body.rosterSha256)throw new RosterCatalogueError('source_changed');
  const proof=reviewedStageOrganization(scope.tournamentId,scope.teamId);
  if(!proof||proof.externalTeamId!==body.externalTeamId||proof.evidenceSha256!==body.evidenceSha256)throw new RosterCatalogueError('conflict');
  return this.repository.applyStageOrganization(owner,scope.tournamentId,scope.teamId,body.rosterSha256,body.requestId,proof);
 }
 async selectTournamentOrganization(owner:string,scope:TournamentTeam,externalTeamId:string,rosterSha:string,requestId:string){
  const {rosters}=await this.context(scope);
  if(rosters?.status!=='ready'||rosters.snapshot?.source.payloadSha256!==rosterSha)throw new RosterCatalogueError('source_changed');
  const saved=await this.repository.historyOrganization(owner,scope.teamId);
  if(saved?.decisionId===requestId&&saved.externalTeamId===externalTeamId)return saved;
  const binding=await this.repository.latest(owner,scope.teamId);
  if(saved||binding?.source.team?.provider==='opendota'||await this.repository.historyDecisionUsed(requestId))throw new RosterCatalogueError('conflict');
  const observation=await this.source('team:'+externalTeamId);
  const candidate=catalogueTeamCandidate(observation,externalTeamId);
  if(!candidate)throw new RosterCatalogueError('invalid');
  const profile={name:candidate.name,fetchedAt:observation.source.fetchedAt,payloadSha256:observation.source.payloadSha256};
  return this.repository.confirmHistoryOrganization(owner,scope.teamId,scope.tournamentId,rosterSha,externalTeamId,{profile,requestId});
 }
 async resetTournamentOrganization(owner:string,scope:TournamentTeam,decisionId:string){
  await this.context(scope);
  return this.repository.resetHistoryOrganization(owner,scope.teamId,decisionId);
 }
 private async heroNames(maps:TournamentReviewMap[]){
  const players=maps.flatMap(m=>m.sides.flatMap(s=>s.players??[]));
  const ids=[...new Set(players.flatMap(p=>p.heroId?[p.heroId]:[]))];
  if(!ids.length)return;
  const heroes=(await sql<{id:string;name:string}>`SELECT id::text,localized_name AS name FROM heroes WHERE id=ANY(${ids}::int[])`.execute(this.db)).rows;
  const names=new Map(heroes.map(h=>[h.id,h.name]));
  for(const p of players){
   const name=p.heroId&&names.get(p.heroId);
   if(name&&name.length<=256)p.heroName=name;
  }
 }
 async accountEvidence(scope:TournamentTeam,rosterSha256:string,accounts:string[],archive?:Db,includeAppearances=false){
  const {rosters}=await this.context(scope);
  if(rosters?.status!=='ready'||rosters.snapshot?.source.payloadSha256!==rosterSha256)
   throw new RosterCatalogueError('source_changed');
  const team=rosters.snapshot.data.find(t=>t.providerTeamId===scope.teamId)!;
  const url=configuredScheduleAuthority(this.db);
  try{
   return await readAccountEvidence(this.db,archive,accounts,team.name,
    async at=>url?withScheduleAuthority(url,async db=>{
     const list=await readTournamentReviewList(db,scope.tournamentId);
     if(list||!includeAppearances||!team.name)return {list};
     try{return {list,recent:await readRecentLeagues(db,team.name,at)};}
     catch{return {list,recent:null};}
    }):{list:null},includeAppearances);
  }catch{throw new RosterCatalogueError('source_unavailable');}
 }
 async tournamentMaps(scope:TournamentTeam){
  await this.context(scope);
  const url=configuredScheduleAuthority(this.db);
  if(!url)return {status:'not_found',list:null};
  try{
   const list=await withScheduleAuthority(url,db=>readTournamentReviewList(db,scope.tournamentId));
   if(!list)return {status:'not_found',list:null};
   await this.heroNames(list.maps);
   return {status:'ready',list};
  }catch{return {status:'unavailable',list:null};}
 }
 async tournamentMapOrganizations(scope:TournamentTeam,mapId:string,includePlayers=false){
  await this.context(scope);
  try{
   const result=catalogueMapOrganizations(await this.source('map:'+mapId),mapId,includePlayers);
   if(includePlayers)await this.heroNames([result]);
   return result;
  }
  catch{throw new RosterCatalogueError('source_unavailable');}
 }
 async search(matchId:Scope,kind:'teams'|'players',query:string){await this.context(matchId);
  if(kind==='players')return this.players(query);
  const numeric=CatalogIdSchema.safeParse(query),key=numeric.success?'team:'+numeric.data:'directory';
  let observation:CatalogueObservation;
  try{observation=await this.source(key);}catch(error){
   const shared=await this.shared?.search('teams',query);
   if(shared)return RosterCatalogueSearchResultSchema.parse(shared);
   throw error;
  }
  const candidate=numeric.success?catalogueTeamCandidate(observation,numeric.data):null;
  const items=numeric.success?(candidate?[candidate]:[]):catalogueDirectoryCandidates(observation,query);
  if(!items.length){
   const shared=await this.shared?.search('teams',query);
   if(shared)return RosterCatalogueSearchResultSchema.parse(shared);
  }
  return RosterCatalogueSearchResultSchema.parse({items,source:'opendota',sourceEndpoint:observation.source.endpoint,fetchedAt:observation.source.fetchedAt,payloadSha256:observation.source.payloadSha256});}
 async apply(owner:string,matchId:Scope,request:ReviewRequest,selectionBasis?:'previously_verified_player_links'|'confirm_local_accounts'){
  const {opponents}=await this.context(matchId);if(!opponents.some(t=>t.providerTeamId===request.providerTeamId))throw new RosterCatalogueError('invalid');
  // Serialize preparation across processes without holding a pooled connection during HTTP.
  const lease=await this.repository.prepareLease(owner,request.providerTeamId);
  try{return await this.applySelected(owner,matchId,request,lease,selectionBasis);}finally{await this.repository.releasePreparation(owner,request.providerTeamId,lease);}
 }
 private async applySelected(owner:string,matchId:Scope,request:ReviewRequest,lease:string,mode?:'previously_verified_player_links'|'confirm_local_accounts'){
  const quick=mode==='confirm_local_accounts';
  const selectionBasis=mode==='previously_verified_player_links'?mode:undefined;
  let {tournamentId,opponents,rosters}=await this.context(matchId);const team=rosters?.snapshot?.data.find(t=>t.providerTeamId===request.providerTeamId);
  if(!opponents.some(t=>t.providerTeamId===request.providerTeamId)||!team||!request.players.every(p=>team.players.some(r=>r.providerPlayerId===p.providerPlayerId)))throw new RosterCatalogueError('invalid');
  if(quick&&(typeof matchId==='string'||matchId.teamId!==request.providerTeamId||team.players.length!==5||
    request.teamProvider!=='pandascore'||request.teamId!==matchId.teamId||request.review||request.registrySha256||
    request.expectedRevision!==0||(request.sharedRevision??0)!==0||(this.direct&&request.sharedRevision!==0)||
    request.players.some(p=>!p.localPlayerId||!p.linkToken||p.profileSha256)))throw new RosterCatalogueError('invalid');
  const replay=await this.repository.replay(owner,request);if(replay)return replay;
  // Saving authorizes one bounded refresh of a stale roster; changed bytes still require owner review.
  if(rosters?.status==='stale')rosters=await this.upcoming.refreshTournamentForPreparation(tournamentId);
  if(rosters?.status!=='ready'||rosters.snapshot?.source.payloadSha256!==request.rosterSha256)throw new RosterCatalogueError('source_changed');
  // The match editor can submit automatically. Only the tournament's
  // explicit owner editor may resolve an overlapping registration.
  if((typeof matchId==='string'||mode||request.review)&&rosterOverlaps(rosters.snapshot.data,team).length)
   throw new RosterCatalogueError('conflict');
  const stageOnly=request.review?.saveScope==='stage';
  if(request.review||quick){
   if(typeof matchId==='string'||matchId.teamId!==request.providerTeamId||(request.review&&request.review.tournamentId!==tournamentId)||
     overlapsOtherEntrant(rosters.snapshot.data,request.providerTeamId,request.players)||
     new Set(team.players.map(p=>p.providerPlayerId)).size!==team.players.length)throw new RosterCatalogueError('conflict');
   const current=await this.repository.latest(owner,request.providerTeamId,tournamentId);
   if(current&&!stageOnly)throw new RosterCatalogueError('conflict');
  }
  if(await this.repository.revision(owner,request.providerTeamId)!==request.expectedRevision)throw new RosterCatalogueError('conflict');
  const local=new PlayerCatalogueRepository(this.db);await local.checkLinks(owner,request);
  const localCards=await local.cards(request.players.flatMap(p=>p.localPlayerId?[p.localPlayerId]:[]));
  if(request.players.some(p=>p.localPlayerId&&!localCards.some(c=>c.localPlayerId===p.localPlayerId&&c.id===p.accountId)))throw new RosterCatalogueError('conflict');
  const registry=request.registrySha256?await this.source('registry'):null;if(registry&&registry.source.payloadSha256!==request.registrySha256)throw new RosterCatalogueError('source_changed');
  // Organization identity comes from its own numeric profile, not players' current-membership fields.
  const panda=request.teamProvider==='pandascore';if(panda&&(request.teamId!==request.providerTeamId||!team.name?.trim()))throw new RosterCatalogueError('invalid');
  const previous=await this.repository.latest(owner,request.providerTeamId),previousSource=previous?.source.team;
  const reusedTeam=previousSource?.provider===(panda?'pandascore':'opendota')&&previousSource.externalTeamId===request.teamId?previous:null;
  const teamSource=panda||reusedTeam?null:await this.source('team:'+request.teamId);
  if(teamSource&&teamSource.source.endpoint!==`/teams/${request.teamId}`)throw new RosterCatalogueError('source_changed');
  const profiles:CatalogueObservation[]=[];for(const p of request.players.filter(p=>p.profileSha256&&!p.localPlayerId)){
   const profile=await this.source('player:'+p.accountId);if(profile.source.payloadSha256!==p.profileSha256)throw new RosterCatalogueError('source_changed');profiles.push(profile);
  }
  let reviews;try{reviews=prepareRosterReviews(registry,teamSource,request.players,profiles,new Date().toISOString());}catch{throw new RosterCatalogueError('invalid');}
  const provisioner=new IdentityProvisioner(this.db),plans=[];
  for(const review of reviews){const plan=await provisioner.preview(review);if(plan.status==='blocked')throw new RosterCatalogueError('conflict');plans.push({review,plan});}
  // Re-preview after each batch: identity revision changes, numeric proof never does.
  const appliedRows:Awaited<ReturnType<IdentityProvisioner['preview']>>['rows']=[];
  for(const {review} of plans){const plan=await provisioner.preview(review);if(plan.status==='blocked')throw new RosterCatalogueError('conflict');
   try{const applied=await provisioner.apply(review,plan.fingerprint);appliedRows.push(...applied.planAfter.rows);}catch(e){if(e instanceof IdentityProvisionError)throw new RosterCatalogueError('conflict');throw e;}}
  const localTeam=reusedTeam?{id:reusedTeam.teamId,name:reusedTeam.teamName}:panda?await this.repository.pandaTeam(request.providerTeamId,team.name!,{fetchedAt:rosters.snapshot!.source.fetchedAt,payloadSha256:request.rosterSha256}):
   await this.repository.openDotaTeam(request.teamId,catalogueTeamCandidate(teamSource,request.teamId)!.name,
    null,teamSource!.source.fetchedAt);
  await this.repository.checkPreparation(owner,request.providerTeamId,lease);
  const players=request.players.map(p=>{const row=appliedRows.find(r=>r.accountId===p.accountId),card=localCards.find(c=>c.id===p.accountId);
   return {...p,playerId:card?.localPlayerId??row!.playerId!,name:card?.name??row!.alias,proMaps:0,identityStatus:'verified' as const};});
  // This owner association supports current role hints only, never historical identity evidence.
  const persist=async(tx:Db)=>{
   if(request.review||quick){
    if(await entrantOverlap(tx,owner,rosters!.snapshot!,request.providerTeamId,players))throw new RosterCatalogueError('conflict');
   }
   if(request.review){
    const repo=new RosterCatalogueRepository(tx);
    const binding=(stageOnly?await repo.latestSelection(owner,request.providerTeamId,tournamentId):null)
      ??await repo.latestSelection(owner,request.providerTeamId);
    if(binding)await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lineup-template-team:'+binding.teamId},0))`.execute(tx);
    const existing=binding&&await new LineupTemplateRepository(tx).current(binding.teamId,{
      tournamentId,providerTeamId:binding.providerTeamId,bindingRevision:binding.revision
    });
    // Validate the old scope before creating a new binding with its own role revision.
    if(stageOnly?(existing?.revision??0)!==request.review.expectedRoleRevision:!!existing)
     throw new RosterCatalogueError('conflict');
   }
   if(stageOnly||quick){
    // Provider identities are global. A stage decision cannot replace an existing link.
    const links=new PlayerCatalogueRepository(tx);
    for(const p of players){
     const {rows}=await links.link(owner,p.providerPlayerId);
     if(rows.some(r=>r.accountId!==p.accountId||r.playerId!==p.playerId))throw new RosterCatalogueError('conflict');
    }
   }
   if(!stageOnly){
    const roleRepo=new RoleProfileRepository(tx),old=await roleRepo.binding(owner,localTeam.id);
    const roleBinding={...old.binding,pandaTournamentId:tournamentId,pandaTeamId:request.providerTeamId,
     pandaPlayers:players.map(p=>({playerId:p.playerId,providerPlayerId:p.providerPlayerId}))};
    if(JSON.stringify(old.binding)!==JSON.stringify(roleBinding))await roleRepo.saveBinding(owner,localTeam.id,{requestId:randomUUID(),expectedRevision:old.revision,binding:roleBinding,confirmedByOwner:true});
   }
   const localSnapshot=localCards.map(c=>({...c,aliases:undefined}));
   const source=registry?.source??profiles[0]?.source??{fetchedAt:new Date().toISOString(),payloadSha256:createHash('sha256').update(JSON.stringify(localSnapshot)).digest('hex')};
   const saved=await new RosterCatalogueRepository(tx).save(owner,request,{providerTeamId:request.providerTeamId,teamId:localTeam.id,teamName:localTeam.name,
    revision:request.expectedRevision+1,recordedAt:new Date().toISOString(),players,usable:true,
    source:{provider:registry||profiles.length?'opendota':'local',fetchedAt:source.fetchedAt,payloadSha256:source.payloadSha256,
     ...(stageOnly?{tournamentId}:{}),...(selectionBasis?{selectionBasis}:{}),...(localSnapshot.length?{localCards:localSnapshot}:{}),
     rosterFetchedAt:rosters.snapshot!.source.fetchedAt,rosterSha256:request.rosterSha256,
     ...(profiles.length?{profiles:profiles.map(p=>({accountId:p.source.endpoint.slice(9),fetchedAt:p.source.fetchedAt,payloadSha256:p.source.payloadSha256}))}:{}),
     team:reusedTeam?previousSource!:{provider:panda?'pandascore':'opendota',externalTeamId:request.teamId,fetchedAt:panda?rosters.snapshot!.source.fetchedAt:teamSource!.source.fetchedAt,
      payloadSha256:panda?request.rosterSha256:teamSource!.source.payloadSha256}}},team.players);
   if(request.review){
    if(!saved.usable||saved.players.some(p=>p.identityStatus!=='verified'))throw new RosterCatalogueError('conflict');
    const {roles,expectedRoleRevision}=request.review;
    const lineup=saved.players.map(p=>({playerId:p.playerId,rolePos:roles.find(r=>r.providerPlayerId===p.providerPlayerId)!.rolePos}));
    await new LineupTemplateRepository(tx).save(owner,saved.teamId,{requestId:request.requestId,
      expectedRevision:stageOnly?0:expectedRoleRevision,confirmedByOwner:true,lineup,
      ...(stageOnly?{scope:{tournamentId,providerTeamId:saved.providerTeamId,bindingRevision:saved.revision}}:{})});
    if(this.direct&&!stageOnly)await this.direct.write(saved,request.requestId,request.sharedRevision,lineup,true);
   }else if(this.direct&&!selectionBasis)await this.direct.write(saved,request.requestId,request.sharedRevision);
   return saved;
  };
  return this.db.isTransaction?persist(this.db):this.db.transaction().execute(persist);
 }
}
export const liveCatalogueProvider=(databaseUrl:string):CatalogueProvider=>async (key,query)=>{
 const runtime=createProviderRuntime({...process.env,DATABASE_URL:databaseUrl},3);
 try{
  if(key.startsWith('search:')){if(!query||discoveryKey(query)!==key)throw new RosterCatalogueError('invalid');
   return await new OpenDotaPlayerSearchClient(new PostgresProviderBudget(runtime.db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)}),{apiKey:process.env.OPENDOTA_API_KEY}).read(query);}
  if(key==='directory')return await new OpenDotaTeamDirectoryClient(new PostgresProviderBudget(runtime.db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
   daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)}),{apiKey:process.env.OPENDOTA_API_KEY}).read();
  if(key.startsWith('map:'))return await runtime.client.getMatchSource(key.slice(4));
  return key==='registry'?await runtime.client.getProPlayers():key.startsWith('player:')?await runtime.client.getPlayer(key.slice(7)):await runtime.client.getTeam(key.slice(5));
 }finally{await runtime.close();}
};
