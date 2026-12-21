import {z} from 'zod';
import {CatalogIdSchema} from './catalog.js';
import {Steam32Schema} from './identity.js';
const Sha=z.string().regex(/^[a-f0-9]{64}$/);
const Time=z.iso.datetime({precision:3});
export const PreparationScopeSchema=z.object({tournamentId:CatalogIdSchema,providerTeamId:CatalogIdSchema}).strict();
const Player=z.object({providerPlayerId:CatalogIdSchema,accountId:Steam32Schema,rolePos:z.number().int().min(1).max(5).nullable()}).strict();
export const PreparationSelectionSchema=z.object({
 players:z.array(Player).length(5),
 source:z.object({rosterSha256:Sha,identityProofSha256:Sha,roleProofSha256:Sha.nullable(),observedAt:Time,knownAt:Time.nullable(),fetchedAt:Time}).strict(),
 policyVersion:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/)
}).strict().superRefine((value,ctx)=>{
 const roles=value.players.flatMap(p=>p.rolePos===null?[]:[p.rolePos]);
 if(new Set(value.players.map(p=>p.providerPlayerId)).size!==5||new Set(value.players.map(p=>p.accountId)).size!==5||new Set(roles).size!==roles.length)
  ctx.addIssue({code:'custom',message:'Distinct players, accounts and assigned roles required'});
 if(roles.length&&!value.source.roleProofSha256)ctx.addIssue({code:'custom',message:'Role evidence required'});
 if(value.source.observedAt>value.source.fetchedAt)ctx.addIssue({code:'custom',message:'Observation cannot follow fetch'});
 if(value.source.knownAt!==null&&value.source.knownAt>value.source.fetchedAt)ctx.addIssue({code:'custom',message:'Known time cannot follow fetch'});
}).transform(value=>({...value,players:[...value.players].sort((a,b)=>BigInt(a.providerPlayerId)<BigInt(b.providerPlayerId)?-1:1)}));
export const PreparationWriteSchema=z.object({requestId:z.uuid(),expectedRevision:z.number().int().min(0).max(2147483646),
 scope:PreparationScopeSchema,selection:PreparationSelectionSchema}).strict();
// The automatic server command accepts a scope/revision, never client-supplied evidence or origin.
export const PreparationCommandSchema=PreparationWriteSchema.omit({selection:true}).strict();
export const PreparationDecisionSchema=z.object({scope:PreparationScopeSchema,revision:z.number().int().positive(),
 origin:z.enum(['owner','automatic']),selection:PreparationSelectionSchema,recordedAt:Time}).strict();
export type PreparationScope=z.infer<typeof PreparationScopeSchema>;
export type PreparationWrite=z.infer<typeof PreparationWriteSchema>;
export type PreparationDecision=z.infer<typeof PreparationDecisionSchema>;
export type PreparationCommand=z.infer<typeof PreparationCommandSchema>;
