import type {FastifyInstance,FastifyReply} from 'fastify';
import {z} from 'zod';
import {CatalogIdSchema} from '@dota/contracts';
import {SeriesAttemptCommandSchema,SeriesJournalCursorSchema} from '../../../../../packages/contracts/dist/series/journal.js';
import {SeriesJournalConflict,SeriesJournalRepository} from '../../../../../packages/db/dist/journal/series.js';
import type {Db} from '@dota/db';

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

export function registerSeriesJournal(app:FastifyInstance,db:Db) {
  const journal=new SeriesJournalRepository(db);
  app.get('/api/v1/forecast-journal/series',async(req,reply)=>{
    if(empty.safeParse(req.query).success) return journal.list(req.ownerSession!.owner.id);
    const cursor=SeriesJournalCursorSchema.safeParse(req.query);
    if(!cursor.success) return invalid(reply);
    return journal.list(req.ownerSession!.owner.id,cursor.data);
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
