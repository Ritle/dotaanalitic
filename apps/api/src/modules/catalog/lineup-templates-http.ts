import {z} from 'zod';
import type {FastifyInstance} from 'fastify';
import {CatalogIdSchema} from '@dota/contracts';
import {FivePlayerIdsSchema,LineupTemplateWriteSchema,LineupTemplateScopeSchema,templateMatchesPlayers} from './lineup-templates-contract.js';
import {LineupTemplateRepository,LineupTemplateError} from './lineup-templates-repository.js';
import type {AutomaticLineupRoles} from './automatic-lineup-roles.js';
import {GeneralError} from '../lineup-sync/general.js';
export function registerLineupTemplates(app:FastifyInstance,repository:LineupTemplateRepository,automatic:AutomaticLineupRoles){
 for(const method of ['GET','POST'] as const)app.route<{Params:{id:string}}>({method,url:'/api/v1/teams/:id/lineup-template',config:{rateLimit:{max:30,timeWindow:'1 minute'}},handler:async(req,reply)=>{
  if(method==='POST'&&req.ownerSession?.role!=='owner')return reply.code(403).send({error:{code:'OWNER_REQUIRED',message:'Только владелец может изменять пятёрки и роли.',requestId:req.id}});
  const id=CatalogIdSchema.safeParse(req.params.id),body=LineupTemplateWriteSchema.safeParse(req.body);
   const query=z.object({playerIds:z.string().max(99).transform(text=>text.split(',')).pipe(FivePlayerIdsSchema).optional(),
    tournamentId:CatalogIdSchema.optional(),providerTeamId:CatalogIdSchema.optional(),bindingRevision:z.coerce.number().int().positive().optional()}).strict()
    .refine(q=>[q.tournamentId,q.providerTeamId,q.bindingRevision].every(v=>v===undefined)||LineupTemplateScopeSchema.safeParse({tournamentId:q.tournamentId,providerTeamId:q.providerTeamId,bindingRevision:q.bindingRevision}).success).safeParse(req.query);
   if(!id.success||!query.success||method==='POST'&&(!body.success||Object.keys(query.data).length))return reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Выберите пять разных игроков, роли 1–5 и полную привязку заявки.',requestId:req.id}});
  try{
   if(method==='POST'&&body.success)return await repository.save(req.ownerSession!.owner.id,id.data,body.data);
   const scope=query.data.tournamentId?LineupTemplateScopeSchema.parse({tournamentId:query.data.tournamentId,providerTeamId:query.data.providerTeamId,bindingRevision:query.data.bindingRevision}):undefined;
   const report=await repository.report(id.data,scope),ids=query.data.playerIds;
   if(!ids||templateMatchesPlayers(id.data,ids,report.current))return report;
   return {...report,automatic:await automatic.forPlayers(id.data,ids)};
  }
  catch(e){
   if(e instanceof GeneralError)return reply.code(e.conflict?409:503).send({error:{code:e.conflict?'SHARED_LINEUP_CONFLICT':'SHARED_LINEUP_UNAVAILABLE',requestId:req.id,
    message:e.conflict?'Общая пятёрка или роли изменились. Перечитайте шаблон и проверьте игроков.':'Нет подтверждения от VPS. Повторите запрос после восстановления связи.'}});
   if(!(e instanceof LineupTemplateError))throw e;const status={not_found:404,conflict:409,forbidden:403,invalid:400}[e.code];
   return reply.code(status).send({error:{code:e.code==='forbidden'?'OWNER_REQUIRED':e.code==='conflict'?'LINEUP_TEMPLATE_CONFLICT':e.code==='not_found'?'NOT_FOUND':'VALIDATION_ERROR',requestId:req.id,
    message:e.code==='forbidden'?'Только владелец может изменять пятёрки и роли.':e.code==='conflict'?'Роли или заявка уже изменились. Обновите составы, перечитайте роли и подтвердите выбор заново.':e.code==='not_found'?'Команда не найдена.':'Игроки отсутствуют в локальном каталоге.'}});
  }
 }});
}
