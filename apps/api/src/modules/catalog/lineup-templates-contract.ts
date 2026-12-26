import {z} from 'zod';
import {AccountFivePreparationSchema} from '../upcoming/account-five-contract.js';
import {CatalogIdSchema,HistoryRefreshResponseSchema,OwnerLoginSchema,RecentFiveSchema,Steam32Schema,TournamentTeamPreparationSchema} from '@dota/contracts';
export const OwnerPermissionErrorSchema=z.object({error:z.object({code:z.literal('OWNER_REQUIRED')})});
export const AccountAccessSchema=z.object({role:z.enum(['owner','user']),canManageLineups:z.boolean()}).strict();
export const TemplateLineupSchema=z.array(z.object({playerId:CatalogIdSchema,rolePos:z.number().int().min(1).max(5)}).strict()).length(5)
 .refine(rows=>new Set(rows.map(p=>p.playerId)).size===5&&new Set(rows.map(p=>p.rolePos)).size===5,'Five distinct players and roles required');
export const FivePlayerIdsSchema=z.array(CatalogIdSchema).length(5).refine(ids=>new Set(ids).size===5);
export const LineupTemplateScopeSchema=z.object({tournamentId:CatalogIdSchema,providerTeamId:CatalogIdSchema,bindingRevision:z.number().int().positive()}).strict();
export type LineupTemplateScope=z.infer<typeof LineupTemplateScopeSchema>;
export const AutomaticLineupSchema=z.object({teamId:CatalogIdSchema,lineup:TemplateLineupSchema,
 source:z.literal('pro_maps'),mapCount:z.number().int().min(3).max(20),recordedAt:z.iso.datetime(),expiresAt:z.iso.datetime()}).strict();
export type AutomaticLineup=z.infer<typeof AutomaticLineupSchema>;
export const SteamProgressSchema=z.discriminatedUnion('status',[
 z.object({status:z.literal('unavailable')}).strict(),
 z.object({status:z.literal('ready'),asOf:z.iso.datetime(),
  pause:z.object({reason:z.enum(['day','month','provider']),until:z.iso.datetime()}).strict().nullable(),
  accounts:z.array(z.object({accountId:Steam32Schema,
   state:z.enum(['queued','checking','retry','refresh','matched','no_match']),at:z.iso.datetime().nullable()
  }).strict()).min(1).max(15).refine(rows=>new Set(rows.map(r=>r.accountId)).size===rows.length)
 }).strict()
]);
export type SteamProgress=z.infer<typeof SteamProgressSchema>;
export const SteamRefreshRequest=z.object({rosterSha256:z.string().regex(/^[a-f0-9]{64}$/),
 accounts:z.array(Steam32Schema).min(1).max(15).refine(ids=>new Set(ids).size===ids.length)}).strict();
export const SteamRefreshSchema=z.object({progress:SteamProgressSchema,
 aliases:z.array(z.object({accountId:Steam32Schema,name:z.string().min(1).max(200),observedAt:z.iso.datetime()}).strict()).max(150)
}).strict().refine(({progress,aliases})=>aliases.every(l=>progress.status==='ready'&&
 progress.accounts.some(a=>a.accountId===l.accountId&&a.state==='matched'&&a.at===l.observedAt)));
export type SteamRefresh=z.infer<typeof SteamRefreshSchema>;
export const TournamentTeamRolesPreparationSchema=TournamentTeamPreparationSchema.extend({
 accountPreparation:AccountFivePreparationSchema.optional(),
 steamProgress:SteamProgressSchema.optional(),
 recentFives:z.array(RecentFiveSchema).max(3).optional(),recentFivesUnavailable:z.literal(true).optional(),
 recentFivesByAccounts:z.literal(true).optional(),
 recentFiveSearch:z.object({checkedAt:z.iso.datetime(),eligibleMaps:z.number().int().nonnegative()}).strict().optional(),
 generalRoleRevision:z.number().int().nonnegative().optional(),
 roleReadiness:z.enum(['confirmed','automatic','not_confirmed','lineup_changed','unavailable']).optional(),
 confirmedRoles:TemplateLineupSchema.optional(),automaticRoles:AutomaticLineupSchema.optional(),
 roleRevision:z.number().int().positive().optional(),generalRolesConfirmedAt:z.iso.datetime().optional(),
 history:HistoryRefreshResponseSchema.optional(),historyQueueUnavailable:z.literal(true).optional()});
export type TournamentTeamRolesPreparation=z.infer<typeof TournamentTeamRolesPreparationSchema>;
export const LineupTemplateWriteSchema=z.object({requestId:z.uuid().transform(id=>id.toLowerCase()),expectedRevision:z.number().int().min(0).max(2147483646),
 sharedRevision:z.number().int().min(0).max(2147483646).optional(),confirmedByOwner:z.literal(true),lineup:TemplateLineupSchema,scope:LineupTemplateScopeSchema.optional()}).strict();
export const LineupTemplateSchema=z.object({teamId:CatalogIdSchema,revision:z.number().int().positive(),lineup:TemplateLineupSchema,scope:LineupTemplateScopeSchema.optional(),
 confirmedBy:z.object({id:z.uuid(),login:OwnerLoginSchema}),confirmedAt:z.iso.datetime()}).strict();
export const LineupTemplateReportSchema=z.object({teamId:CatalogIdSchema,current:LineupTemplateSchema.nullable(),general:LineupTemplateSchema.nullable().optional(),
 shared:z.object({revision:z.number().int().nonnegative(),roles:z.object({lineup:TemplateLineupSchema,confirmedAt:z.iso.datetime()}).nullable()}).optional(),
 history:z.array(LineupTemplateSchema).max(20),hasMore:z.boolean(),automatic:AutomaticLineupSchema.optional()}).strict();
export type LineupTemplateWrite=z.infer<typeof LineupTemplateWriteSchema>;
export type LineupTemplate=z.infer<typeof LineupTemplateSchema>;
export function templateMatchesPlayers<T extends Pick<LineupTemplate,'teamId'|'lineup'>>(teamId:string,playerIds:readonly (string|null)[],template:T|null|undefined):template is T{
 return !!template&&template.teamId===teamId&&playerIds.length===5&&new Set(playerIds).size===5&&
  TemplateLineupSchema.safeParse(template.lineup).success&&template.lineup.every(p=>playerIds.includes(p.playerId));
}
