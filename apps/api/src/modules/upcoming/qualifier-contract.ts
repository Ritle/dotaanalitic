import {z} from 'zod';
import {CatalogIdSchema} from '@dota/contracts';
const time=z.iso.datetime({precision:3});
export const QualifierBindingSchema=z.object({
  leagueId:CatalogIdSchema,label:z.string().trim().min(2).max(160),bracketUrl:z.url({protocol:/^https$/}).max(2048),
  fromAt:time,untilAt:time,exclusiveWindow:z.literal(true),
}).strict().refine(b=>b.fromAt<b.untilAt && Date.parse(b.untilAt)-Date.parse(b.fromAt)<=90*86400000);
export const QualifierStageStatusSchema=z.object({
  stage:z.object({id:z.uuid(),leagueId:CatalogIdSchema,label:z.string(),bracketUrl:z.string(),fromAt:time,untilAt:time,
    lastScan:time.nullable(),status:z.string(),verified:z.number().int(),pending:z.number().int(),
    issues:z.array(z.object({matchId:CatalogIdSchema,reason:z.string()}))}).nullable(),
});
