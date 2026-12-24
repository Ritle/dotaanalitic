import {z} from 'zod';
import {CatalogIdSchema,MapSteam32Schema} from '@dota/contracts';

const count=z.number().int().nonnegative();
const reviewSide=z.object({
 leagueId:CatalogIdSchema,teamId:CatalogIdSchema,name:z.string().max(256).nullable(),
 maps:z.number().int().min(1).max(100),mapId:CatalogIdSchema,side:z.enum(['radiant','dire']),
 startedAt:z.iso.datetime(),provider:z.enum(['opendota','valve'])
}).strict();
export type AccountReviewSide=z.infer<typeof reviewSide>;
export type AccountReviewTarget=AccountReviewSide & {accountId:string};
const appearance=z.object({
 source:z.enum(['stage','recent','archive']),provider:z.enum(['opendota','valve']),
 teamId:CatalogIdSchema,leagueId:CatalogIdSchema,mapId:CatalogIdSchema,
 startedAt:z.iso.datetime(),fetchedAt:z.iso.datetime(),maps:z.number().int().positive()
}).strict();
export type AccountAppearance=z.infer<typeof appearance>;
export const AccountEvidenceRequest=z.object({
 rosterSha256:z.string().regex(/^[0-9a-f]{64}$/),
 includeSides:z.literal(true).optional(),
 includeAppearances:z.literal(true).optional(),
 accounts:z.array(MapSteam32Schema).min(1).max(150).refine(ids=>new Set(ids).size===ids.length)
}).strict();

export const AccountEvidenceSchema=z.object({
 checkedAt:z.iso.datetime(),
 archive:z.enum(['included','not_configured','unavailable']),
 appearancesIncomplete:z.literal(true).optional(),
 league:z.object({
  status:z.enum(['available','partial','no_team','ambiguous','no_maps','unavailable']),
  provider:z.enum(['opendota','valve']).nullable(),checkedAt:z.iso.datetime().nullable(),
  maps:count,teamMaps:count
 }).strict(),
 items:z.array(z.object({
  accountId:MapSteam32Schema,teamMaps:count.nullable(),otherLabel:count,proMaps:count.nullable(),
  appearances:z.array(appearance).max(5).optional(),
  otherTeams:z.array(reviewSide).max(100).optional()
 }).strict().refine(item=>!item.otherTeams||item.otherTeams.reduce((n,t)=>n+t.maps,0)===item.otherLabel)).max(150)
}).strict();
export type AccountEvidence=z.infer<typeof AccountEvidenceSchema>;
