import {z} from 'zod';
import {CatalogIdSchema} from '@dota/contracts';
const time=z.iso.datetime({precision:3});
export const BracketCheckSchema=z.object({
  checkedAt:time,period:z.object({fromAt:time,untilAt:time}).nullable(),finished:z.number().int().nonnegative().nullable(),
  candidates:z.array(z.object({id:CatalogIdSchema,status:z.enum(['compared','empty','outside','unavailable']),
    matched:z.number().int(),maps:z.number().int(),unresolved:z.number().int(),unidentified:z.number().int(),
    bothConfirmed:z.number().int().default(0),oneConfirmed:z.number().int().default(0),
    ambiguous:z.array(z.object({id:CatalogIdSchema,teams:z.string()}))}))
});
export const QualifierSuggestionSchema=z.object({
  status:z.enum(['closed','not_closed','unavailable']),
  period:z.object({fromAt:time,untilAt:time}).nullable(),
  candidates:z.array(z.object({id:CatalogIdSchema,name:z.string()})),
  stageFetchedAt:time.nullable(),catalogueFetchedAt:time.nullable(),
});
export const QualifierBindingSchema=z.object({
  leagueId:CatalogIdSchema,label:z.string().trim().min(2).max(160),bracketUrl:z.url({protocol:/^https$/}).max(2048),
  fromAt:time,untilAt:time,exclusiveWindow:z.literal(true),
}).strict().refine(b=>b.fromAt<b.untilAt && Date.parse(b.untilAt)-Date.parse(b.fromAt)<=90*86400000);
export const QualifierStageStatusSchema=z.object({
  stage:z.object({id:z.uuid(),leagueId:CatalogIdSchema,label:z.string(),bracketUrl:z.string(),fromAt:time,untilAt:time,
    lastScan:time.nullable(),status:z.string(),verified:z.number().int(),pending:z.number().int(),
    issues:z.array(z.object({matchId:CatalogIdSchema,reason:z.string()}))}).nullable(),
});
