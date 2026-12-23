import {z} from 'zod';
import {CatalogIdSchema as Id} from './catalog.js';
import {Steam32Schema} from './identity.js';
import {UpcomingMatchSchema} from './upcoming.js';
const Sha=z.string().regex(/^[a-f0-9]{64}$/),Time=z.iso.datetime({precision:3});
export const RosterCatalogueSearchSchema=z.object({kind:z.enum(['teams','players']),query:z.string().trim().min(1).max(200)}).strict();
export const RosterCataloguePrepareSchema=z.object({externalSearch:z.boolean().optional()}).strict();
export const TournamentTeamPrepareRequestSchema=RosterCataloguePrepareSchema.extend({editSaved:z.literal(true).optional()});
export const RosterCatalogueCandidateSchema=z.object({id:Id,name:z.string().max(256),teamId:Id.nullable(),teamName:z.string().max(256).nullable(),provider:z.enum(['opendota','pandascore']).optional(),profileSha256:Sha.optional(),
 liquipedia:z.object({checkedAt:Time,sha256:Sha}).strict().optional(),
 localPlayerId:Id.optional(),discovery:z.boolean().optional(),reason:z.string().max(256).optional(),aliases:z.array(z.string().max(256)).max(30).optional(),proMaps:z.number().int().nonnegative().optional(),observedAt:Time.optional()}).strict();
export const RosterCatalogueSearchResultSchema=z.object({items:z.array(RosterCatalogueCandidateSchema).max(25),source:z.enum(['opendota','local','shared_registry','liquipedia','combined']),fetchedAt:Time,payloadSha256:Sha,
 sourceEndpoint:z.string().max(1000).optional(),registrySha256:Sha.nullable().optional(),warning:z.enum(['source_unavailable','external_search_deferred']).optional()}).strict();
const Pair=z.object({providerPlayerId:Id,accountId:Steam32Schema,profileSha256:Sha.optional(),localPlayerId:Id.optional(),linkToken:Sha.optional()}).strict();
export const RosterCatalogueApplySchema=z.object({requestId:z.uuid(),providerTeamId:Id,teamId:Id,teamProvider:z.enum(['opendota','pandascore']).optional(),expectedRevision:z.number().int().nonnegative(),
 sharedRevision:z.number().int().min(0).max(2147483646).optional(),
 rosterSha256:Sha,registrySha256:Sha.nullable(),players:z.array(Pair).length(5),confirmedByOwner:z.literal(true)}).strict().superRefine((v,c)=>{
 if(new Set(v.players.map(p=>p.providerPlayerId)).size!==5||new Set(v.players.map(p=>p.accountId)).size!==5)c.addIssue({code:'custom',message:'Five distinct players required'});
});
export const RosterCatalogueBindingSchema=z.object({providerTeamId:Id,teamId:Id,teamName:z.string(),revision:z.number().int().positive(),recordedAt:Time,
 players:z.array(Pair.extend({playerId:Id,name:z.string(),proMaps:z.number().int().nonnegative(),identityStatus:z.enum(['verified','unknown','conflict'])})).length(5),
 source:z.object({provider:z.enum(['opendota','local']),fetchedAt:Time,payloadSha256:Sha,rosterFetchedAt:Time,rosterSha256:Sha,tournamentId:Id.optional(),
  selectionBasis:z.literal('previously_verified_player_links').optional(),
  team:z.object({provider:z.enum(['opendota','pandascore']),externalTeamId:Id,fetchedAt:Time,payloadSha256:Sha}).optional(),
  profiles:z.array(z.object({accountId:Steam32Schema,fetchedAt:Time,payloadSha256:Sha})).max(5).optional(),localCards:z.array(RosterCatalogueCandidateSchema).max(5).optional()}),usable:z.boolean()}).strict();
const sharedState={sharedRevision:z.number().int().nonnegative().optional(),sharedAccounts:z.array(z.object({providerPlayerId:Id,accountId:Steam32Schema}).strict()).length(5).optional()};
export const RosterCatalogueStateSchema=z.object({matchId:Id,rosterSha256:Sha.nullable(),rosterFetchedAt:Time.nullable(),
 teams:z.array(z.object({...sharedState,entrantConflict:z.literal(true).optional(),providerTeamId:Id,name:z.string().nullable(),players:z.array(z.object({providerPlayerId:Id,name:z.string().nullable(),linkToken:Sha.optional()})).max(30),binding:RosterCatalogueBindingSchema.nullable()})).max(2)}).strict();
export type RosterCatalogueApply=z.infer<typeof RosterCatalogueApplySchema>;
export type RosterCatalogueState=z.infer<typeof RosterCatalogueStateSchema>;
export type RosterCatalogueBinding=z.infer<typeof RosterCatalogueBindingSchema>;
export type RosterCatalogueCandidate=z.infer<typeof RosterCatalogueCandidateSchema>;
export const RosterCataloguePreparedPlayerSchema=z.object({providerPlayerId:Id,name:z.string().nullable(),linkToken:Sha,
 stageConfirmation:z.object({tournamentId:Id,checkedAt:Time,proofSha256:Sha,mapIds:z.array(Id).min(2).max(100),
  days:z.number().int().min(2).max(31)}).strict().optional(),
 status:z.enum(['linked','suggested','ambiguous','not_found','source_unavailable','conflict']),reason:z.enum(['external_search_deferred','source_unavailable']).optional(),candidates:z.array(RosterCatalogueCandidateSchema).max(25)}).strict();
export const RosterCataloguePreparedSchema=z.object({matchId:Id,rosterSha256:Sha.nullable(),registrySha256:Sha.nullable(),preparedAt:Time,
 teams:z.array(z.object({providerTeamId:Id,players:z.array(RosterCataloguePreparedPlayerSchema).max(30)})).max(2)}).strict();
export type RosterCataloguePrepared=z.infer<typeof RosterCataloguePreparedSchema>;
const TournamentUpcomingMatchSchema=UpcomingMatchSchema.pick({providerMatchId:true,opponents:true,scheduledAt:true}).extend({scheduledAt:Time});
export const TournamentRosterOptionsSchema=z.array(z.object({id:Id,label:z.string(),opponents:z.array(z.object({providerTeamId:Id,name:z.string().nullable()})),
 matches:z.array(TournamentUpcomingMatchSchema).default([])}));
const HistoryOrganization=z.object({externalTeamId:Id,name:z.string()}).strict();
export const TournamentHistoryOrganizationSchema=z.union([
 HistoryOrganization.extend({status:z.literal('suggested'),matchIds:z.array(Id).min(2).max(10)}),
 HistoryOrganization.extend({status:z.literal('confirmed'),decisionId:z.uuid(),localTeamId:Id.optional(),matchIds:z.array(Id).min(2).max(10)}),
 HistoryOrganization.extend({status:z.literal('confirmed'),decisionId:z.uuid(),localTeamId:Id.optional(),basis:z.literal('owner_selected_profile'),matchIds:z.tuple([])})
]);
export const ConfirmTournamentOrganizationSchema=z.object({externalTeamId:Id,rosterSha256:Sha,confirmedByOwner:z.literal(true)}).strict();
export const SelectTournamentOrganizationSchema=ConfirmTournamentOrganizationSchema.extend({requestId:z.uuid()});
export const StageHistoryOrganizationSchema=HistoryOrganization.extend({
 leagueId:Id, matchIds:z.array(Id).min(1).max(10), reviewedAt:Time, evidenceSha256:Sha,
 decision:z.object({decisionId:z.uuid(),localTeamId:Id}).strict().nullable()
});
export type StageHistoryOrganization=z.infer<typeof StageHistoryOrganizationSchema>;
export const ReviewedOrganizationStagesSchema=z.array(z.object({
 id:Id,label:z.string(),reviewedAt:Time,leagueId:Id,
 teams:z.array(HistoryOrganization.extend({providerTeamId:Id,matchIds:z.array(Id).min(1).max(10),
  archive:z.object({evidenceSha256:Sha,decisionId:z.uuid().nullable()}).optional()}))
}).strict());
export const ApplyStageOrganizationSchema=SelectTournamentOrganizationSchema.extend({evidenceSha256:Sha});
export const TournamentMapOrganizationLookupSchema=z.object({mapId:Id,includePlayers:z.literal(true).optional()}).strict();
export const MapSteam32Schema=z.string().regex(/^[1-9]\d{0,9}$/).pipe(Steam32Schema).refine(id=>id!=='4294967295');
const MapAccount=z.object({accountId:MapSteam32Schema,
 name:z.string().max(256).nullable(),persona:z.string().max(256).nullable(),
 heroId:Id.nullable(),heroName:z.string().max(256).optional()}).strict();
export type TournamentMapAccount=z.infer<typeof MapAccount>;
const MapOrganizationSide=z.object({externalTeamId:Id.nullable(),name:z.string().max(256).nullable(),
 players:z.array(MapAccount).length(5).optional()}).strict();
export const TournamentMapOrganizationsSchema=z.object({
 mapId:Id,
 source:z.object({provider:z.literal('opendota'),fetchedAt:Time,payloadSha256:Sha}).strict()
}).and(z.discriminatedUnion('status',[
 z.object({status:z.literal('incomplete'),sides:z.tuple([])}),
 z.object({status:z.literal('ready'),startedAt:Time,sides:z.tuple([
  MapOrganizationSide.extend({side:z.literal('radiant')}),
  MapOrganizationSide.extend({side:z.literal('dire')})
 ])})
])).refine(result=>{
 const accounts=result.sides.flatMap(s=>s.players?.map(p=>p.accountId)??[]);
 return new Set(accounts).size===accounts.length;
});
export type TournamentMapOrganizations=z.infer<typeof TournamentMapOrganizationsSchema>;
export const TournamentMapListSchema=z.object({
 tournamentId:Id,leagueId:Id,leagueName:z.string().min(1).max(256),checkedAt:Time,
 maps:z.array(TournamentMapOrganizationsSchema).max(100)
}).strict().refine(r=>new Set(r.maps.map(m=>m.mapId)).size===r.maps.length&&
 r.maps.every(m=>m.status==='ready'&&m.startedAt<m.source.fetchedAt&&m.source.fetchedAt<=r.checkedAt&&
  m.sides.some(s=>s.players)&&m.sides.every(s=>s.externalTeamId)&&m.sides[0].externalTeamId!==m.sides[1].externalTeamId));
export type TournamentMapList=z.infer<typeof TournamentMapListSchema>;
// Valve grids are a separate, complete, roster-only source. Keep single-ID
// lookup and the OpenDota collector on their original contracts.
const ValveMapSide=MapOrganizationSide.extend({
 externalTeamId:Id,name:z.string().trim().min(1).max(256),
 players:z.array(MapAccount.extend({name:z.null(),persona:z.null(),heroId:Id})).length(5)
});
const ValveMapBase=z.object({
 status:z.literal('ready'),mapId:Id,startedAt:Time,
 sides:z.tuple([ValveMapSide.extend({side:z.literal('radiant')}),ValveMapSide.extend({side:z.literal('dire')})])
}).strict();
function completeValveSides(m:z.infer<typeof ValveMapBase>){
 const players=m.sides.flatMap(s=>s.players);
 return m.sides[0].externalTeamId!==m.sides[1].externalTeamId&&
  new Set(players.map(p=>p.accountId)).size===10&&new Set(players.map(p=>p.heroId)).size===10;
}
const valveSource=z.object({provider:z.literal('valve'),leagueId:Id,seriesId:Id,fetchedAt:Time,payloadSha256:Sha}).strict();
const ValveRosterMap=ValveMapBase.extend({source:valveSource.extend({
 scope:z.literal('roster_review_only'),fixtureId:Id
})}).refine(completeValveSides);
// A league grid has no PandaScore stage or fixture. Only the recent-five editor
// accepts these maps, never the stage-bound list or its primary-source fallback.
const ValveLeagueMap=ValveMapBase.extend({source:valveSource.extend({
 scope:z.literal('league_roster_only')
})}).refine(completeValveSides);
export const RecentLeagueListSchema=z.object({
 leagueId:Id,leagueName:z.string().trim().min(1).max(256),startsAt:Time,endsAt:Time,checkedAt:Time,
 grid:z.object({fetchedAt:Time,payloadSha256:Sha}).strict(),
 maps:z.array(ValveLeagueMap).min(1).max(100)
}).strict().refine(r=>r.grid.fetchedAt<=r.checkedAt&&new Set(r.maps.map(m=>m.mapId)).size===r.maps.length&&
 r.maps.every(m=>m.source.leagueId===r.leagueId&&m.startedAt>=r.startsAt&&m.startedAt<r.endsAt&&
  m.startedAt<r.grid.fetchedAt&&m.startedAt<m.source.fetchedAt&&m.source.fetchedAt<=r.checkedAt));
export type RecentLeagueList=z.infer<typeof RecentLeagueListSchema>;
export const ValveRosterListSchema=z.object({
 tournamentId:Id,leagueId:Id,leagueName:z.string().min(1).max(256),checkedAt:Time,
 grid:z.object({fetchedAt:Time,payloadSha256:Sha}).strict(),
 maps:z.array(ValveRosterMap).min(1).max(100)
}).strict().refine(r=>r.grid.fetchedAt<=r.checkedAt&&new Set(r.maps.map(m=>m.mapId)).size===r.maps.length&&
 r.maps.every(m=>m.source.leagueId===r.leagueId&&m.startedAt<r.grid.fetchedAt&&
  m.startedAt<m.source.fetchedAt&&m.source.fetchedAt<=r.checkedAt));
export const TournamentReviewListSchema=z.union([TournamentMapListSchema,ValveRosterListSchema]);
export type TournamentReviewList=z.infer<typeof TournamentReviewListSchema>;
export type TournamentReviewMap=TournamentReviewList['maps'][number];
// Cross-stage evidence is descriptive only. Keep the latest map unchanged, in
// particular Valve's strict no-names projection. Spellings have separate sources.
export const RecentFiveSchema=z.object({
 map:z.union([ValveRosterMap,ValveLeagueMap,TournamentMapOrganizationsSchema]),side:z.enum(['radiant','dire']),
 count:z.number().int().min(2),teamIds:z.array(Id).min(1),leagueIds:z.array(Id).min(1),
 checkedAt:Time,labels:z.array(z.object({
  accountId:MapSteam32Schema,name:z.string().trim().min(1).max(256),
  source:z.enum(['map','detail','local','registry','profile','steam_alias','stratz','professional_alias']),observedAt:Time,mapId:Id.optional(),
  aliasProof:z.object({providerPlayerId:Id,professionalName:z.string().trim().min(1).max(200),
   source:z.string().regex(/^https:\/\/cyberscore\.live\/en\/players\/[a-z0-9_-]+\/$/),
   directorySha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),valveTeamId:Id.optional()
  }).strict().refine(a=>!!a.directorySha256!==!!a.valveTeamId).optional(),
  profileTeamId:Id.nullable().optional(),
  priorAppearance:z.object({teamId:Id,mapId:Id,startedAt:Time,observedAt:Time}).strict().optional()
 }).strict()).max(250)
}).strict().refine(r=>{
 const map=r.map,side=map.sides.find(s=>s.side===r.side);
 return map.status==='ready'&&map.startedAt<map.source.fetchedAt&&map.source.fetchedAt<=r.checkedAt&&
  !!side?.players&&!!side.externalTeamId&&r.teamIds.includes(side.externalTeamId)&&
  (map.source.provider!=='valve'||r.leagueIds.includes(map.source.leagueId))&&
  r.labels.every(l=>side.players!.some(p=>p.accountId===l.accountId)&&l.observedAt<=r.checkedAt&&
    (!!l.mapId===(l.source==='map'||l.source==='detail'))&&((l.profileTeamId!==undefined)===(l.source==='stratz'))&&
    ((l.aliasProof!==undefined)===(l.source==='professional_alias'))&&(!l.aliasProof||!!l.priorAppearance)&&
    (!l.aliasProof?.valveTeamId||l.aliasProof.valveTeamId===side.externalTeamId)&&
    (!l.priorAppearance||((l.source==='stratz'||l.source==='professional_alias')&&l.priorAppearance.teamId===side.externalTeamId&&
     l.priorAppearance.mapId!==map.mapId&&l.priorAppearance.startedAt.slice(0,10)<map.startedAt.slice(0,10)&&
     l.priorAppearance.startedAt<l.priorAppearance.observedAt&&l.priorAppearance.observedAt<=r.checkedAt&&
     Date.parse(l.priorAppearance.startedAt)>=Date.parse(r.checkedAt)-30*86400000)));
});
export type RecentFive=z.infer<typeof RecentFiveSchema>;
export const TournamentMapSuggestionsSchema=z.object({
 status:z.enum(['ready','not_found','unavailable']),list:TournamentReviewListSchema.nullable()
}).strict().refine(r=>(r.status==='ready')===(r.list!==null));
export const ResetTournamentOrganizationSchema=z.object({decisionId:z.uuid()}).strict();
export const ResetTournamentOrganizationResponseSchema=z.object({status:z.literal('reset')}).strict();
const TournamentHistoryComparisonSchema=z.object({
 mapId:Id,startedAt:Time,side:z.enum(['radiant','dire']),externalTeamId:Id,teamName:z.string(),
 registration:z.array(z.object({providerPlayerId:Id,name:z.string().nullable(),accountId:Steam32Schema.nullable(),
  status:z.enum(['played','absent','unverified'])}).strict()).max(30),
 mapPlayers:z.array(z.object({accountId:Steam32Schema,name:z.string().nullable()}).strict()).length(5)
}).strict();
export type TournamentHistoryComparison=z.infer<typeof TournamentHistoryComparisonSchema>;
const TournamentRoleReadinessSchema=z.enum(['confirmed','not_confirmed','lineup_changed','unavailable']);
export type TournamentRoleReadiness=z.infer<typeof TournamentRoleReadinessSchema>;
export const TournamentTeamPreparationSchema=z.object({
 ...sharedState,
 providerTeamId:Id, rosterSha256:Sha, registrySha256:Sha.nullable(), revision:z.number().int().nonnegative(),
 status:z.enum(['ready','review','incomplete']), players:z.array(RosterCataloguePreparedPlayerSchema).max(30),
 historyOrganization:TournamentHistoryOrganizationSchema.optional(),
 stageOrganization:StageHistoryOrganizationSchema.optional(),
 historyComparison:TournamentHistoryComparisonSchema.nullable().optional(),
 roleReadiness:TournamentRoleReadinessSchema.optional(),
 recentAccounts:z.array(z.object({
  account:RosterCatalogueCandidateSchema, teamName:z.string(), matchId:Id, startedAt:Time,
  maps:z.number().int().min(1).max(10), nameAtMatch:z.string().nullable(),sharedRoster:z.literal(true).optional()
 })).optional(),
 binding:RosterCatalogueBindingSchema.nullable()
}).strict();
export type TournamentTeamPreparation=z.infer<typeof TournamentTeamPreparationSchema>;
