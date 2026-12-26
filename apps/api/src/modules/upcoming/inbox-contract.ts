import {z} from 'zod';
import {AccountFivePreparationSchema} from './account-five-contract.js';
import {CatalogIdSchema,RosterCatalogueApplySchema} from '@dota/contracts';
import {TournamentTeamRolesPreparationSchema} from '../catalog/lineup-templates-contract.js';

export const InboxSchema=z.object({
  automaticReady:z.array(z.object({
   tournamentId:CatalogIdSchema,label:z.string(),providerTeamId:CatalogIdSchema,name:z.string().nullable(),
   preparation:AccountFivePreparationSchema.refine(p=>p.status==='ready'&&p.basis==='statistical')
  }).strict()).optional(),
  checks:z.array(z.object({
    tournamentId:CatalogIdSchema,providerTeamId:CatalogIdSchema,stageCheck:z.string().regex(/^[0-9a-f]{64}$/),
    checkedAt:z.iso.datetime(),status:z.enum(['review','ready','unavailable']),reasons:z.array(z.string())
  }).strict()).optional(),
  checkedAt:z.iso.datetime(),activeStages:z.number().int().nonnegative(),
  waitingStages:z.number().int().nonnegative(),pendingChecks:z.number().int().nonnegative(),
  issues:z.array(z.object({
    tournamentId:CatalogIdSchema,label:z.string(),providerTeamId:CatalogIdSchema,name:z.string().nullable(),
    checkedAt:z.iso.datetime(),reasons:z.array(z.string())
  }).strict())
}).strict();
export const InboxEditorSchema=z.object({
  name:z.string().nullable(),fetchedAt:z.iso.datetime(),team:TournamentTeamRolesPreparationSchema
}).strict();
export const CombinedReviewSchema=z.object({
  saveScope:z.enum(['general','stage']).optional(),
  catalogue:RosterCatalogueApplySchema,
  expectedRoleRevision:z.number().int().nonnegative().max(2147483646),
  roles:z.array(z.object({providerPlayerId:CatalogIdSchema,rolePos:z.number().int().min(1).max(5)}).strict()).length(5)
}).strict().refine(({catalogue,roles})=>new Set(roles.map(r=>r.rolePos)).size===5&&
  catalogue.players.every(p=>p.linkToken&&roles.some(r=>r.providerPlayerId===p.providerPlayerId)));
export type CombinedReview=z.infer<typeof CombinedReviewSchema>;
