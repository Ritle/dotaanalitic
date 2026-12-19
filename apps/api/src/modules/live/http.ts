import {z} from 'zod';
import type {FastifyInstance} from 'fastify';
import type {LiveScheduleService} from './service.js';
import {Bo5ArchiveSchema} from './bo5-archive-contract.js';
import final from './dl30-bo5.json' with {type:'json'};
const Empty=z.object({}).strict();
export function registerLiveSchedule(app:FastifyInstance,service:LiveScheduleService){
 app.get('/api/v1/draft-lab/bo5-archive',async(req,reply)=>{
  if(!Empty.safeParse(req.query).success)
   return reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Архив не принимает параметры.',requestId:req.id}});
  return Bo5ArchiveSchema.parse(final);
 });
 for(const method of ['GET','POST'] as const)app.route({method,url:'/api/v1/live'+(method==='POST'?'/refresh':''),handler:async(req,reply)=>{
  if(!Empty.safeParse(req.query).success||method==='POST'&&!Empty.safeParse(req.body??{}).success)
   return reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Некорректный запрос текущих матчей.',requestId:req.id}});
  return service.read(method==='POST');
 }});
}
