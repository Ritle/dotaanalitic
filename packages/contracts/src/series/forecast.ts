import {z} from 'zod';
import {CatalogIdSchema} from '../catalog.js';
import type {UpcomingMatch} from '../upcoming.js';
export const SeriesBestOfSchema=z.union([z.literal(1),z.literal(3),z.literal(5)]);
export type SeriesBestOf=z.infer<typeof SeriesBestOfSchema>;
export const SeriesForecastReadinessSchema=z.object({
 targetUnit:z.literal('series'),provider:z.literal('pandascore'),providerMatchId:CatalogIdSchema,
 bestOf:z.number().int().min(1).max(20).nullable(),scheduledAt:z.iso.datetime({offset:true}).nullable(),
 checkedAt:z.iso.datetime({offset:true}),sourceFetchedAt:z.iso.datetime({offset:true}).nullable(),
 sourceSha256:z.string().regex(/^[a-f0-9]{64}$/).nullable(),
 tournamentCoverage:z.array(z.object({teamId:CatalogIdSchema,observedAt:z.iso.datetime(),
   expected:z.number().int().positive(),loaded:z.number().int().nonnegative(),verified:z.number().int().nonnegative()})).max(2).optional(),
 status:z.literal('unavailable'),teamAWinProbability:z.null(),teamBWinProbability:z.null(),
 modelVersion:z.null(),reasons:z.array(z.string().min(1)).min(1),
}).strict();
export type SeriesForecastReadiness=z.infer<typeof SeriesForecastReadinessSchema>;

const PatchPracticeFiveSchema=z.array(CatalogIdSchema).length(5);
export const SeriesPatchPracticeLineupsSchema=z.object({
 teamA:PatchPracticeFiveSchema,teamB:PatchPracticeFiveSchema,
}).strict().refine(lineups=>new Set([...lineups.teamA,...lineups.teamB]).size===10);
export type SeriesPatchPracticeLineups=z.infer<typeof SeriesPatchPracticeLineupsSchema>;
const PlayerPatchPracticeSchema=z.object({
 playerId:CatalogIdSchema,knownPatchMaps:z.number().int().nonnegative(),unknownPatchMaps:z.number().int().nonnegative(),
}).strict();
export const SeriesPatchPracticeSchema=z.discriminatedUnion('status',[
 z.object({status:z.literal('ready'),checkedAt:z.iso.datetime(),fromAt:z.iso.datetime(),observedAt:z.iso.datetime(),
  basis:z.enum(['replay','release']).default('release'),patchLabel:z.string().min(1),teamA:z.array(PlayerPatchPracticeSchema).length(5),
  teamB:z.array(PlayerPatchPracticeSchema).length(5),
  descriptiveArchive:z.discriminatedUnion('status',[
   z.object({status:z.literal('ready'),source:z.literal('descriptive_archive'),fetchedAt:z.iso.datetime().nullable(),
    patchEvidence:z.object({basis:z.literal('replay_header'),patchLabel:z.string().min(1),reviewedAt:z.iso.datetime().nullable()}).strict().optional(),
    mapCount:z.number().int().nonnegative(),players:z.array(z.object({playerId:CatalogIdSchema,
     knownPatchMaps:z.number().int().nonnegative().default(0),otherPatchMaps:z.number().int().nonnegative().default(0),
     unknownPatchMaps:z.number().int().nonnegative()}).strict()).length(10)}).strict(),
   z.object({status:z.literal('unavailable'),reason:z.enum(['IDENTITY_UNAVAILABLE','WINDOW_TOO_LARGE','SOURCE_UNAVAILABLE'])}).strict()
  ]).optional()}).strict(),
 z.object({status:z.literal('unavailable'),reason:z.enum(['SCHEDULE_UNAVAILABLE','PATCH_UNKNOWN','LINEUP_UNKNOWN','WINDOW_TOO_LARGE'])}).strict(),
]);

export function scheduledSeriesReadiness(observation:{match:UpcomingMatch;fetchedAt:string;snapshotSha256:string},
 checkedAt:string,reasons:readonly string[]):SeriesForecastReadiness {
 const m=observation.match;
 const formatReasons=SeriesBestOfSchema.safeParse(m.seriesBestOf).success?[]:
   [m.seriesBestOf===null?'SERIES_FORMAT_UNKNOWN':'SERIES_FORMAT_UNSUPPORTED'];
 return SeriesForecastReadinessSchema.parse({targetUnit:'series',provider:'pandascore',providerMatchId:m.providerMatchId,
   bestOf:m.seriesBestOf,scheduledAt:m.scheduledAt,checkedAt,sourceFetchedAt:observation.fetchedAt,sourceSha256:observation.snapshotSha256,
   status:'unavailable',teamAWinProbability:null,teamBWinProbability:null,modelVersion:null,
   reasons:[...reasons,...formatReasons,'SERIES_MODEL_NOT_VALIDATED']});
}

/** Research comparison only: these are source-checked outcomes, not training labels or published forecasts. */
export const SeriesDiagnosticExampleSchema=z.object({
 seriesKey:z.string().min(1).max(160),forecastId:z.string().min(1).max(160),bestOf:SeriesBestOfSchema,
 startedAt:z.iso.datetime({offset:true}),endedAt:z.iso.datetime({offset:true}),
 baseIssuedAt:z.iso.datetime({offset:true}),featureCutoffAt:z.iso.datetime({offset:true}),
 mapProbability:z.number().finite().min(0).max(1),teamAWon:z.boolean(),
 sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const SeriesDiagnosticInputSchema=z.array(SeriesDiagnosticExampleSchema).max(10000);
