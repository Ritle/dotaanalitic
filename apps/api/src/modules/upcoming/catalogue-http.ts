import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {CatalogIdSchema,ConfirmTournamentOrganizationSchema,SelectTournamentOrganizationSchema,ResetTournamentOrganizationSchema,RosterCatalogueSearchSchema,RosterCatalogueApplySchema,RosterCataloguePrepareSchema,TournamentMapOrganizationLookupSchema,TournamentTeamPrepareRequestSchema} from '@dota/contracts';
import {RosterCatalogueError,RoleProfileQueryError} from '@dota/db';
import {RosterCatalogueService} from './catalogue-service.js';
export function registerRosterCatalogue(app:FastifyInstance,service:RosterCatalogueService){
 const common=['search','apply','prepare'] as const;
 for(const tournament of [false,true])for(const action of tournament?[...common,'confirm-organization','select-organization','reset-organization','map-organizations'] as const:['state',...common] as const){
  const base=tournament?'/api/v1/upcoming/tournaments/:id/teams/:teamId/catalogue':'/api/v1/upcoming/:id/catalogue';
  app.route<{Params:{id:string;teamId?:string}}>({method:action==='state'?'GET':'POST',
  url:base+(action==='state'?'':'/'+action),config:{rateLimit:{max:action==='prepare'&&tournament?120:60,timeWindow:'1 minute'}},handler:async(req,reply)=>{
   try{const id=CatalogIdSchema.parse(req.params.id);z.object({}).strict().parse(req.query);
    const scope=tournament?{tournamentId:id,teamId:CatalogIdSchema.parse(req.params.teamId)}:id;
    const owner=req.ownerSession!.owner.id;
    if(action==='state')return await service.state(owner,id);
    if(action==='confirm-organization'&&typeof scope!=='string'){
     const body=ConfirmTournamentOrganizationSchema.parse(req.body);
     return await service.confirmTournamentOrganization(owner,scope,body.externalTeamId,body.rosterSha256);
    }
    if(action==='select-organization'&&typeof scope!=='string'){
     const body=SelectTournamentOrganizationSchema.parse(req.body);
     return await service.selectTournamentOrganization(owner,scope,body.externalTeamId,body.rosterSha256,body.requestId);
    }
    if(action==='reset-organization'&&typeof scope!=='string'){
     const {decisionId}=ResetTournamentOrganizationSchema.parse(req.body);
     return await service.resetTournamentOrganization(owner,scope,decisionId);
    }
    if(action==='map-organizations'&&typeof scope!=='string'){
     const {mapId}=TournamentMapOrganizationLookupSchema.parse(req.body);
     return await service.tournamentMapOrganizations(scope,mapId);
    }
    if(action==='prepare'){
     if(typeof scope==='string'){
      const {externalSearch}=RosterCataloguePrepareSchema.parse(req.body);
      return await service.prepare(owner,id,externalSearch??true);
     }
     const {editSaved}=TournamentTeamPrepareRequestSchema.parse(req.body);
     return await service.prepareTournamentTeam(owner,scope,editSaved);
    }
    if(action==='search'){const q=RosterCatalogueSearchSchema.parse(req.body);return await service.search(scope,q.kind,q.query);}
    return await service.apply(owner,scope,RosterCatalogueApplySchema.parse(req.body));
   }catch(e){const code=e instanceof RosterCatalogueError?e.code:e instanceof RoleProfileQueryError?'conflict':e instanceof z.ZodError?'invalid':null;
    if(!code)throw e;return reply.code(code==='source_unavailable'?503:code==='invalid'?400:409).send({error:{code:'CATALOGUE_'+code.toUpperCase(),requestId:req.id,message:{
     invalid:'Выберите команду и пять разных аккаунтов из каталога источника.',conflict:'Сопоставление или данные аккаунтов изменились. Перечитайте связи и проверьте выбранные ID.',
     source_changed:'Заявка или каталог обновились. Обновите составы, перечитайте связи и повторите выбор.',source_unavailable:'Каталог источника пока недоступен или уже обновляется. Повторите поиск позже.'}[code]}});
   }
  }});
 }
}
