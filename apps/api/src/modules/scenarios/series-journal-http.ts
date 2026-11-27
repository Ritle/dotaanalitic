import type {FastifyInstance,FastifyReply} from 'fastify';
import {z} from 'zod';
import {CatalogIdSchema} from '@dota/contracts';
import {SeriesAttemptCommandSchema,SeriesJournalCursorSchema} from '../../../../../packages/contracts/dist/series/journal.js';
import {SeriesJournalConflict,SeriesJournalRepository} from '../../../../../packages/db/dist/journal/series.js';
import type {Db} from '@dota/db';
import type {JournalResultService} from './journal-result-service.js';
import {readSeriesResults} from './series-journal-result.js';
import {readBo3DecisionHistory,recordBo3Decision} from './bo3-result-decisions.js';

const empty=z.object({}).strict();
const params=z.object({id:CatalogIdSchema}).strict();
const historyQuery=z.object({asOf:CatalogIdSchema.optional(),beforeRevision:z.string().regex(/^[1-9]\d{0,9}$/)
  .transform(Number).pipe(z.number().int().max(2147483647)).optional()}).strict();
const invalid=(reply:FastifyReply)=>reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Проверьте параметры журнала серий.'}});
const messages={
  REQUEST_REUSED:'Этот запрос уже использован для другого расчёта.',
  REVISION_CHANGED:'История расчётов изменилась. Обновите встречу.',
  TARGET_CHANGED:'Изменились турнир или участники встречи. Проверьте расписание.',
  TARGET_UNAVAILABLE:'Для записи нужна предстоящая BO3 с двумя командами и актуальным расписанием.'
};

export function registerSeriesJournal(app:FastifyInstance,db:Db,source:JournalResultService) {
  const journal=new SeriesJournalRepository(db);
  app.get('/api/v1/forecast-journal/series',async(req,reply)=>{
    const cursor=SeriesJournalCursorSchema.optional().safeParse(empty.safeParse(req.query).success?undefined:req.query);
    if(!cursor.success) return invalid(reply);
    const owner=req.ownerSession!.owner.id;
    const page=await journal.list(owner,cursor.data);
    const results=await readSeriesResults(db,owner,page.items.map(row=>row.snapshot));
    return {...page,items:page.items.map(row=>({...row,result:results.get(row.snapshot.providerMatchId)}))};
  });
  app.post('/api/v1/forecast-journal/series/:id/result/refresh',{config:{rateLimit:{max:6,timeWindow:'1 minute'}}},async(req,reply)=>{
    const id=params.safeParse(req.params);
    if(!id.success || !empty.safeParse(req.query).success || !empty.safeParse(req.body).success) return invalid(reply);
    const owner=req.ownerSession!.owner.id;
    const latest=await journal.latest(owner,id.data.id);
    if(!latest) return reply.code(404).send({error:{code:'NOT_FOUND',message:'Серия отсутствует в журнале.'}});
    if(!await source.refreshSeries(id.data.id)) return reply.code(503).send({error:{code:'RESULT_UNAVAILABLE',message:'Ответ PandaScore пока недоступен.'}});
    return recordBo3Decision(db,owner,id.data.id);
  });
  app.get('/api/v1/forecast-journal/series/:id/result/history',async(req,reply)=>{
    const id=params.safeParse(req.params), query=historyQuery.omit({asOf:true}).safeParse(req.query);
    if(!id.success || !query.success) return invalid(reply);
    return readBo3DecisionHistory(db,req.ownerSession!.owner.id,id.data.id,query.data.beforeRevision);
  });
  app.get('/api/v1/forecast-journal/series/:id',async(req,reply)=>{
    const id=params.safeParse(req.params), query=historyQuery.safeParse(req.query);
    if(!id.success || !query.success) return invalid(reply);
    return journal.history(req.ownerSession!.owner.id,id.data.id,query.data.asOf,query.data.beforeRevision);
  });
  app.post('/api/v1/upcoming/:id/series-forecast/attempts',async(req,reply)=>{
    const id=params.safeParse(req.params), command=SeriesAttemptCommandSchema.safeParse(req.body);
    if(!id.success || !command.success || !empty.safeParse(req.query).success) return invalid(reply);
    try {return await journal.record(req.ownerSession!.owner.id,id.data.id,command.data);}
    catch(error) {
      if(error instanceof SeriesJournalConflict) return reply.code(409).send({error:{code:error.code,
        message:messages[error.code],currentRevision:error.currentRevision}});
      if(error instanceof Error && ['schedule_target_not_observed','schedule_target_history_limit'].includes(error.message))
        return reply.code(409).send({error:{code:'TARGET_UNAVAILABLE',message:messages.TARGET_UNAVAILABLE}});
      throw error;
    }
  });
}
