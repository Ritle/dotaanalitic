import {z} from 'zod';
import {MapSteam32Schema} from '@dota/contracts';

const count=z.number().int().nonnegative();
export const AccountEvidenceRequest=z.object({
 rosterSha256:z.string().regex(/^[0-9a-f]{64}$/),
 accounts:z.array(MapSteam32Schema).min(1).max(150).refine(ids=>new Set(ids).size===ids.length)
}).strict();

export const AccountEvidenceSchema=z.object({
 checkedAt:z.iso.datetime(),
 archive:z.enum(['included','not_configured','unavailable']),
 league:z.object({
  status:z.enum(['available','partial','no_team','ambiguous','no_maps','unavailable']),
  provider:z.enum(['opendota','valve']).nullable(),checkedAt:z.iso.datetime().nullable(),
  maps:count,teamMaps:count
 }).strict(),
 items:z.array(z.object({
  accountId:MapSteam32Schema,teamMaps:count.nullable(),otherLabel:count,proMaps:count.nullable()
 }).strict()).max(150)
}).strict();
export type AccountEvidence=z.infer<typeof AccountEvidenceSchema>;
