import {z} from 'zod';
import {CatalogIdSchema,Steam32Schema} from '@dota/contracts';
import {AccountRoleReportSchema} from './account-role-contract.js';
import {automaticAccountRoles} from './account-role-application.js';
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const roles=z.array(z.object({accountId:Steam32Schema,rolePos:z.number().int().min(1).max(5)}).strict()).length(5)
 .refine(rows=>new Set(rows.map(p=>p.accountId)).size===5&&new Set(rows.map(p=>p.rolePos)).size===5);
export const AccountFiveRolesWriteSchema=z.object({requestId:z.uuid(),expectedRevision:z.number().int().positive().max(2147483646),roles,confirmedByOwner:z.literal(true)}).strict();
export type AccountFiveRolesWrite=z.infer<typeof AccountFiveRolesWriteSchema>;
export const AccountFiveWriteSchema=z.object({requestId:z.uuid(),expectedRevision:z.number().int().min(0).max(2147483646),
 rosterSha256:sha,mapId:CatalogIdSchema,side:z.enum(['radiant','dire']),mapSha256:sha,
 confirmedByOwner:z.literal(true)}).strict();
export type AccountFiveWrite=z.infer<typeof AccountFiveWriteSchema>;
export const AccountFiveSchema=z.object({revision:z.number().int().positive(),tournamentId:CatalogIdSchema,providerTeamId:CatalogIdSchema,
 recordedAt:z.iso.datetime(),rosterSha256:sha,
 map:z.object({id:CatalogIdSchema,provider:z.enum(['opendota','valve']),side:z.enum(['radiant','dire']),teamId:CatalogIdSchema,startedAt:z.iso.datetime(),fetchedAt:z.iso.datetime(),sha256:sha}).strict(),
 players:z.array(z.object({accountId:Steam32Schema,name:z.string().min(1).max(256),
  profile:z.object({source:z.enum(['opendota','local','shared_registry','liquipedia','combined']),endpoint:z.string().max(1000).optional(),fetchedAt:z.iso.datetime(),sha256:sha}).strict()}).strict()).length(5)
 .refine(rows=>new Set(rows.map(p=>p.accountId)).size===5),
 roles:roles.optional(),basis:z.literal('owner_selected_map_participants')}).strict();
export type AccountFive=z.infer<typeof AccountFiveSchema>;
export const AccountFivePreparationSchema=z.object({
 status:z.enum(['ready','review','unavailable']),reasons:z.array(z.string()),revision:z.number().int().positive(),checkedAt:z.iso.datetime(),
 players:z.array(z.object({accountId:Steam32Schema,name:z.string().min(1).max(256)}).strict()).length(5)
  .refine(rows=>new Set(rows.map(p=>p.accountId)).size===5),
 basis:z.enum(['owner','statistical']).nullable(),roles:roles.optional(),report:AccountRoleReportSchema.optional()
}).strict().refine(value=>{
 if(value.status!=='ready')return value.basis===null&&!value.roles&&!value.report;
 if(value.reasons.length||!value.basis||!value.roles||value.roles.some(r=>!value.players.some(p=>p.accountId===r.accountId)))return false;
 if(value.basis==='owner')return !value.report;
 const automatic=automaticAccountRoles(value.players.map(p=>p.accountId),value.revision,value.report??null);
 return !!automatic&&automatic.every(r=>value.roles!.some(p=>p.accountId===r.accountId&&p.rolePos===r.rolePos));
});
export type AccountFivePreparation=z.infer<typeof AccountFivePreparationSchema>;
export const AccountFiveStateSchema=z.object({current:AccountFiveSchema.nullable()}).strict();
export const AccountFiveResolveSchema=z.object({revision:z.number().int().positive()}).strict();
export const AccountFivePrepareSchema=AccountFiveResolveSchema.extend({automaticRoles:z.literal(true).optional()});
export const ResolvedAccountFiveSchema=z.object({revision:z.number().int().positive(),teamId:CatalogIdSchema,teamName:z.string(),recordedAt:z.iso.datetime(),
 roles:roles.optional(),
 automaticRoleReport:AccountRoleReportSchema.optional(),
 players:z.array(z.object({playerId:CatalogIdSchema,accountId:Steam32Schema,name:z.string()}).strict()).length(5)
 .refine(rows=>new Set(rows.map(p=>p.playerId)).size===5&&new Set(rows.map(p=>p.accountId)).size===5)}).strict().refine(value=>{
 if(!value.automaticRoleReport)return true;
 const automatic=automaticAccountRoles(value.players.map(p=>p.accountId),value.revision,value.automaticRoleReport);
 return !!automatic&&!!value.roles&&automatic.every(p=>value.roles!.some(r=>r.accountId===p.accountId&&r.rolePos===p.rolePos));
});
export type ResolvedAccountFive=z.infer<typeof ResolvedAccountFiveSchema>;
