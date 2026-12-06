import {z} from 'zod';
import {CatalogIdSchema as Id} from './catalog.js';
export const SeriesPlanFingerprintSchema=z.string().regex(/^[a-f0-9]{64}$/);
const ReviewedMeetingSchema=z.object({
  providerSeriesId:Id,
  pandaScoreMatchId:Id,
  bestOf:z.literal([1,2,3,5]),
  playedMapIds:z.array(Id).min(1).max(5),
  observedAt:z.iso.datetime({precision:3}),
  evidenceSha256:SeriesPlanFingerprintSchema,
}).strict().refine(meeting=>meeting.playedMapIds.length<=meeting.bestOf &&
  new Set(meeting.playedMapIds).size===meeting.playedMapIds.length,{
    path:['playedMapIds'],message:'Expected distinct played maps within the reviewed format',
  });
export const SeriesProvisionRequestSchema=z.object({providerSeriesIds:z.array(Id).min(1).max(50)
  .refine(ids=>new Set(ids).size===ids.length),snapshotAt:z.iso.datetime({precision:3}),
  reviewedMeetings:z.array(ReviewedMeetingSchema).min(1).max(50).optional(),
}).strict().refine(({providerSeriesIds,reviewedMeetings})=>{
  if(!reviewedMeetings)return true;
  const mapIds=reviewedMeetings.flatMap(meeting=>meeting.playedMapIds);
  return reviewedMeetings.every(meeting=>providerSeriesIds.includes(meeting.providerSeriesId)) &&
    new Set(reviewedMeetings.map(meeting=>meeting.providerSeriesId)).size===reviewedMeetings.length &&
    new Set(reviewedMeetings.map(meeting=>meeting.pandaScoreMatchId)).size===reviewedMeetings.length &&
    new Set(mapIds).size===mapIds.length;
},{path:['reviewedMeetings'],message:'Reviewed meetings must refer to distinct requested series, fixtures and maps'});
export const SeriesProvisionResultSchema=z.object({created:z.number().int().nonnegative(),mappings:z.array(z.object({
  providerSeriesId:Id,seriesId:z.uuid(),mapIds:z.array(Id),created:z.boolean()}).strict()),
  mapWrites:z.literal(0),historicalAvailability:z.literal('not_assessed'),trainingReady:z.literal(false),deployable:z.literal(false)}).strict();
