import {z} from 'zod';
import {CatalogIdSchema as Id} from '../catalog.js';
import {SeriesForecastReadinessSchema} from './forecast.js';

const Revision=z.number().int().positive().max(2147483647);
const Team=z.object({providerTeamId:Id,name:z.string().max(200).nullable(),
  catalogueBindingId:Id.nullable(),roleTemplateId:Id.nullable()}).strict();
export const SeriesJournalSnapshotSchema=SeriesForecastReadinessSchema.extend({
  bestOf:z.literal(3),scheduledAt:z.iso.datetime(),sourceFetchedAt:z.iso.datetime(),
  sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),leagueId:Id,editionId:Id,tournamentId:Id,
  teamA:Team,teamB:Team
}).refine(s=>s.teamA.providerTeamId!==s.teamB.providerTeamId);
export type SeriesJournalSnapshot=z.infer<typeof SeriesJournalSnapshotSchema>;
export const SeriesJournalEntrySchema=z.object({id:Id,revision:Revision,snapshot:SeriesJournalSnapshotSchema,
  countsInMetrics:z.literal(false)}).strict();
export const SeriesAttemptCommandSchema=z.object({requestId:z.uuid(),baseRevision:Revision.or(z.literal(0))}).strict();
export const SeriesJournalCursorSchema=z.object({asOf:Id,before:Id}).strict().refine(c=>BigInt(c.before)<=BigInt(c.asOf));
const Source=z.object({receiptId:Id,sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),fetchedAt:z.iso.datetime({offset:true})});
const Score=Source.extend({scoreA:z.number().int().min(0).max(2),scoreB:z.number().int().min(0).max(2)});
export const SeriesJournalResultSchema=z.discriminatedUnion('state',[
  z.object({state:z.literal('invalid_receipt'),receiptId:Id}),
  Source.extend({state:z.literal('unresolved'),reason:z.string()}),
  Score.extend({state:z.literal('provider'),reason:z.string(),mapNumber:z.number().int().min(1).max(3).optional()}),
  Score.extend({state:z.literal('verified'),seriesId:Id.optional(),pairReviewId:Id.optional(),
    bindingBasis:z.enum(['first_map','direct','inventory']).optional(),maps:z.array(z.object({
    providerGameId:Id,matchId:Id,outcomeReceiptId:Id
  })).min(2).max(3)})
]);
export type SeriesJournalResult=z.infer<typeof SeriesJournalResultSchema>;
export const Bo3DecisionHistorySchema=z.object({
  items:z.array(z.object({revision:Revision,attemptRevision:Revision,checkedAt:z.iso.datetime(),
    result:SeriesJournalResultSchema}).strict()).max(50),
  nextBeforeRevision:Revision.nullable()
}).strict();
export const SeriesJournalFeedSchema=z.object({items:z.array(SeriesJournalEntrySchema.extend({
  result:SeriesJournalResultSchema.optional()
})).max(50),
  nextCursor:SeriesJournalCursorSchema.nullable()}).strict();
export const SeriesJournalHistorySchema=z.object({items:z.array(SeriesJournalEntrySchema).max(50),
  nextBeforeRevision:Revision.nullable()}).strict();
