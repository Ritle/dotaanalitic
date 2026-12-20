import {z} from 'zod';
import {CatalogIdSchema} from '@dota/contracts';
import {SeriesForecastReadinessSchema,scheduledSeriesReadiness,
 SeriesPatchPracticeLineupsSchema,SeriesPatchPracticeSchema,type SeriesPatchPracticeLineups} from '../../../../../packages/contracts/dist/series/forecast.js';
import {FreshPageScheduleTargetRepository,readSeriesPatchPractice,tournamentMapCoverage,type Db} from '@dota/db';
import type {FastifyInstance} from 'fastify';
import {readDescriptivePractice} from './descriptive-practice.js';

/** Separate target and gate: a map-model activation never authorizes series probabilities. */
export class SeriesReadinessService{
 private readonly targets:FreshPageScheduleTargetRepository;
 constructor(private readonly db:Db,private readonly descriptiveDb?:Db){this.targets=new FreshPageScheduleTargetRepository(db);}
 async patchPractice(id:string,lineups:SeriesPatchPracticeLineups){
  const readiness=await this.read(id,false);
  if(readiness.bestOf!==3 || readiness.reasons.some(reason=>reason!=='SERIES_MODEL_NOT_VALIDATED') ||
    !readiness.scheduledAt || Date.parse(readiness.scheduledAt)<=Date.parse(readiness.checkedAt))
   return {status:'unavailable',reason:'SCHEDULE_UNAVAILABLE'} as const;
  const practice=await readSeriesPatchPractice(this.db,lineups,readiness.checkedAt);
  if(practice.status!=='ready'||!this.descriptiveDb)return SeriesPatchPracticeSchema.parse(practice);
  const descriptiveArchive=await readDescriptivePractice(this.db,this.descriptiveDb,lineups,practice.fromAt,readiness.checkedAt,practice.patchLabel);
  return SeriesPatchPracticeSchema.parse({...practice,descriptiveArchive});
 }
 async read(id:string,includeCoverage=true){
  const base={targetUnit:'series' as const,provider:'pandascore' as const,providerMatchId:CatalogIdSchema.parse(id),
   status:'unavailable' as const,teamAWinProbability:null,teamBWinProbability:null,modelVersion:null};
  try{
   const p=await this.targets.preview(id);
   const readiness=scheduledSeriesReadiness(p.observation,p.checkedAt,p.reasons);
   if(!includeCoverage || readiness.bestOf!==3)return readiness;
   const match=p.observation.match;
   const coverage=await tournamentMapCoverage(this.db,match.tournament.providerTournamentId,
    match.opponents.map(team=>team.providerTeamId),p.checkedAt);
   return coverage.length?{...readiness,tournamentCoverage:coverage}:readiness;
  }catch(e){
   if(!(e instanceof Error)||!['schedule_target_not_observed','schedule_target_history_limit'].includes(e.message))throw e;
   return SeriesForecastReadinessSchema.parse({...base,bestOf:null,scheduledAt:null,checkedAt:new Date().toISOString(),sourceFetchedAt:null,sourceSha256:null,
    reasons:['SERIES_SCHEDULE_UNAVAILABLE','SERIES_MODEL_NOT_VALIDATED']});
  }
 }
}
export function registerSeriesReadiness(app:FastifyInstance,service:SeriesReadinessService){
 app.get('/api/v1/upcoming/:id/series-forecast/patch-practice',async(req,reply)=>{
  const params=z.object({id:CatalogIdSchema}).strict().safeParse(req.params);
  const query=z.object({teamA:z.string().max(99),teamB:z.string().max(99)}).strict().safeParse(req.query);
  const lineups=query.success?SeriesPatchPracticeLineupsSchema.safeParse({
   teamA:query.data.teamA.split(','),teamB:query.data.teamB.split(','),
  }):null;
  if(!params.success||!lineups?.success)return reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Укажите две пятёрки разных игроков.'}});
  try{return await service.patchPractice(params.data.id,lineups.data);}
  catch{return reply.code(503).send({error:{code:'SERIES_PATCH_PRACTICE_UNAVAILABLE',message:'Не удалось загрузить историю на патче.'}});}
 });
 app.get('/api/v1/upcoming/:id/series-forecast/readiness',async(req,reply)=>{
  const params=z.object({id:CatalogIdSchema}).strict().safeParse(req.params);
  if(!params.success||!z.object({}).strict().safeParse(req.query).success)return reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Некорректный запрос прогноза встречи.'}});
  try{return await service.read(params.data.id);}
  catch{return reply.code(503).send({error:{code:'SERIES_READINESS_UNAVAILABLE',message:'Не удалось проверить готовность прогноза встречи.'}});}
 });
}
