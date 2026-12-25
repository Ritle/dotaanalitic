import {z} from 'zod';
import {CatalogIdSchema,Steam32Schema} from '@dota/contracts';
const count=z.number().int().nonnegative();
export const AccountFiveHistoryRequestSchema=z.object({revision:count.positive()}).strict();
export const AccountFiveHistorySchema=z.object({
 revision:count.positive(),checkedAt:z.iso.datetime(),fromAt:z.iso.datetime(),
 participation:z.object({status:z.enum(['ready','partial','unavailable']),maps:count.nullable(),observedAt:z.iso.datetime().nullable(),
  sources:z.array(z.enum(['opendota','valve'])),
  leagues:z.array(z.object({id:CatalogIdSchema,tier:z.string().max(64).nullable(),checkedAt:z.iso.datetime().nullable()}).strict())
 }).strict(),
 archive:z.object({status:z.enum(['ready','not_configured','unavailable']),exactFiveMaps:count.nullable(),knownMapsImported:count.nullable(),
  players:z.array(z.object({accountId:Steam32Schema,maps:count.nullable()}).strict()).length(5).refine(rows=>new Set(rows.map(p=>p.accountId)).size===5)
 }).strict()
}).strict();
export type AccountFiveHistory=z.infer<typeof AccountFiveHistorySchema>;
