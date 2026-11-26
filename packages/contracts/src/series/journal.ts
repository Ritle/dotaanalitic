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
export const SeriesJournalFeedSchema=z.object({items:z.array(SeriesJournalEntrySchema).max(50),
  nextCursor:SeriesJournalCursorSchema.nullable()}).strict();
export const SeriesJournalHistorySchema=z.object({items:z.array(SeriesJournalEntrySchema).max(50),
  nextBeforeRevision:Revision.nullable()}).strict();
