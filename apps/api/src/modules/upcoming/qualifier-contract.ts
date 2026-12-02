import {z} from 'zod';
import {CatalogIdSchema} from '@dota/contracts';
const time=z.iso.datetime({precision:3});
export const ReviewedQualifierOptionsSchema=z.array(z.object({id:CatalogIdSchema,label:z.string()}));
const BracketIssueSchema=z.object({
  reason:z.enum(['missing_team','shared_organization_id','duplicate_name','revoked_link','different_confirmed_id','multiple_meetings',
    'no_meeting','missing_meeting_result','different_teams','map_count','map_details']),
  seriesIds:z.array(CatalogIdSchema).min(1),
  nativeTeams:z.array(z.object({id:CatalogIdSchema.nullable(),name:z.string().nullable(),affected:z.boolean(),
    pandaTeamId:CatalogIdSchema.optional()})),
  meetingIds:z.array(CatalogIdSchema),
  mapCounts:z.object({valve:z.number().int().nonnegative(),pandaScore:z.number().int().nonnegative()}).optional(),
});
export const BracketCheckSchema=z.object({
  checkedAt:time,period:z.object({fromAt:time,untilAt:time}).nullable(),finished:z.number().int().nonnegative().nullable(),
  candidates:z.array(z.object({id:CatalogIdSchema,status:z.enum(['compared','empty','outside','unavailable']),
    matched:z.number().int(),maps:z.number().int(),unresolved:z.number().int(),unidentified:z.number().int(),
    bothConfirmed:z.number().int().default(0),oneConfirmed:z.number().int().default(0),
    ambiguous:z.array(z.object({id:CatalogIdSchema,teams:z.string()})),issues:z.array(BracketIssueSchema).default([])}))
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
  selection:z.object({label:z.string(),leagueId:CatalogIdSchema,fromAt:time,untilAt:time,
    mapCount:z.number().int().positive(),revision:z.string().regex(/^[a-f0-9]{64}$/)}).nullish(),
  stage:z.object({id:z.uuid(),leagueId:CatalogIdSchema,label:z.string(),bracketUrl:z.string(),fromAt:time,untilAt:time,
    lastScan:time.nullable(),status:z.string(),verified:z.number().int(),pending:z.number().int(),
    issues:z.array(z.object({matchId:CatalogIdSchema,reason:z.string()}))}).nullable(),
});
