import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {AccountFiveWriteSchema,AccountFiveResolveSchema,AccountFivePrepareSchema,AccountFiveRolesWriteSchema} from './account-five-contract.js';
import {AccountFiveHistoryRequestSchema} from './account-five-history-contract.js';
import {AccountFiveConflict} from './account-five-store.js';
import {ApplyStageOrganizationSchema} from '@dota/contracts';
import {CatalogIdSchema,ConfirmTournamentOrganizationSchema,SelectTournamentOrganizationSchema,ResetTournamentOrganizationSchema,RosterCatalogueSearchSchema,RosterCatalogueApplySchema,RosterCataloguePrepareSchema,TournamentMapOrganizationLookupSchema,TournamentTeamPrepareRequestSchema} from '@dota/contracts';
import {RosterCatalogueError,RoleProfileQueryError,type Db} from '@dota/db';
import {AccountEvidenceRequest} from './account-evidence-contract.js';
import {SteamRefreshRequest} from '../catalog/lineup-templates-contract.js';
import {AccountRolesUnavailable,RosterCatalogueService} from './catalogue-service.js';
import {GeneralError} from '../lineup-sync/general.js';
import {LineupTemplateError} from '../catalog/lineup-templates-repository.js';
import {CombinedReviewSchema} from './inbox-contract.js';
import {stageCheckKey} from './stage-check.js';
import {archiveRosterSha,reviewedOrganizationStages,reviewedStageOrganization} from './reviewed-stage-organizations.js';
import type {HistoryRefreshService} from '../history/service.js';
const TournamentPreparationRequestSchema=TournamentTeamPrepareRequestSchema.extend({prepareHistory:z.literal(true).optional()});
export function registerRosterCatalogue(app:FastifyInstance,service:RosterCatalogueService,history:HistoryRefreshService,archive?:Db){
 for(const action of ['account-five','select-account-five','resolve-account-five','account-five-roles','account-five-history','account-role-suggestions'] as const)app.post<{Params:{id:string;teamId:string}}>(
  '/api/v1/upcoming/tournaments/:id/teams/:teamId/catalogue/'+action,async(req,reply)=>{
   if(req.ownerSession?.role!=='owner')return reply.code(403).send({error:{code:'OWNER_REQUIRED'}});
   try{
    const scope={tournamentId:CatalogIdSchema.parse(req.params.id),teamId:CatalogIdSchema.parse(req.params.teamId)};
    z.object({}).strict().parse(req.query);
    if(action==='account-five'){z.object({}).strict().parse(req.body);return await service.accountFive(scope);}
    if(action==='account-five-history')return await service.accountFiveHistory(scope,AccountFiveHistoryRequestSchema.parse(req.body).revision,archive);
    if(action==='account-role-suggestions')return await service.accountRoleSuggestions(scope,AccountFiveResolveSchema.parse(req.body).revision,archive);
    if(action==='resolve-account-five'){
     const body=AccountFivePrepareSchema.parse(req.body);
     return await service.resolveAccountFive(scope,body.revision,body.automaticRoles);
    }
    if(action==='account-five-roles')return await service.confirmAccountFiveRoles(scope,AccountFiveRolesWriteSchema.parse(req.body));
    return await service.selectAccountFive(req.ownerSession.owner.id,scope,AccountFiveWriteSchema.parse(req.body));
   }catch(e){
    if(e instanceof AccountRolesUnavailable)return reply.code(503).send({error:{code:'ACCOUNT_ROLES_UNAVAILABLE',message:'Готовые автоматические роли пока недоступны. Можно повторить поиск или назначить роли вручную.'}});
    if(e instanceof z.ZodError)return reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Проверьте выбранную пятёрку.'}});
    if(e instanceof AccountFiveConflict||e instanceof RosterCatalogueError&&e.code!=='source_unavailable')return reply.code(409).send({error:{code:'ACCOUNT_FIVE_CHANGED',message:'Пятёрка или источник изменились. Перечитайте состав перед сохранением.'}});
    req.log.warn({event:'account_five_unavailable'},'Account five storage unavailable');
    if(action==='account-five-history')return reply.code(503).send({error:{code:'ACCOUNT_FIVE_HISTORY_UNAVAILABLE',message:'Не удалось проверить историю. Сохранённая пятёрка не изменена.'}});
    return reply.code(503).send({error:{code:'ACCOUNT_FIVE_UNAVAILABLE',message:'Хранилище составов недоступно. Выбор не подтверждён.'}});
   }
  });
 app.get('/api/v1/upcoming/preparation-inbox',async(req,reply)=>{
  if(req.ownerSession?.role!=='owner')return reply.code(403).send({error:{code:'OWNER_REQUIRED'}});
  const checks=z.object({checks:z.literal('1')}).safeParse(req.query).success;
  try{return await service.inbox(req.ownerSession.owner.id,checks);}
  catch(e){
   if(!(e instanceof GeneralError))throw e;
   return reply.code(503).send({error:{code:'INBOX_UNAVAILABLE',requestId:req.id,message:'Список проверок на VPS сейчас недоступен.'}});
  }
 });
 app.get('/api/v1/upcoming/reviewed-organization-stages',async req=>reviewedOrganizationStages(
  req.ownerSession!.role==='owner'?await service.repository.activeStageDecisions(req.ownerSession!.owner.id):[]));
 const common=['search','apply','prepare'] as const;
 for(const tournament of [false,true])for(const action of tournament?[...common,'review-five','confirm-accounts','save-five','confirm-organization','select-organization','reset-organization','map-organizations','tournament-maps','account-evidence','steam-progress','apply-stage-organization','apply-archived-organization','reset-stage-organization'] as const:['state',...common] as const){
  const base=tournament?'/api/v1/upcoming/tournaments/:id/teams/:teamId/catalogue':'/api/v1/upcoming/:id/catalogue';
  app.route<{Params:{id:string;teamId?:string}}>({method:action==='state'?'GET':'POST',
  url:base+(action==='state'?'':'/'+action),config:{rateLimit:{max:action==='prepare'&&tournament?120:60,timeWindow:'1 minute'}},handler:async(req,reply)=>{
   try{const id=CatalogIdSchema.parse(req.params.id);z.object({}).strict().parse(req.query);
    const scope=tournament?{tournamentId:id,teamId:CatalogIdSchema.parse(req.params.teamId)}:id;
    const owner=req.ownerSession!.owner.id;
    if(action==='state')return await service.state(owner,id);
    if(action==='review-five'&&typeof scope!=='string'){
     z.object({}).strict().parse(req.body);
     return await service.openInboxTeam(owner,scope);
    }
    if(action==='confirm-accounts'&&typeof scope!=='string'){
     return await service.apply(owner,scope,RosterCatalogueApplySchema.parse(req.body),'confirm_local_accounts');
    }
    if(action==='save-five'&&typeof scope!=='string'){
     const {catalogue,...review}=CombinedReviewSchema.parse(req.body);
     if(catalogue.providerTeamId!==scope.teamId)throw new RosterCatalogueError('invalid');
     const binding=await service.apply(owner,scope,{...catalogue,review:{...review,tournamentId:id}});
     if(review.saveScope==='stage'){
      const revision=await service.savedStageRoleRevision(owner,catalogue.requestId,binding);
      if(revision){
       reply.header('X-Lineup-Role-Revision',String(revision));
       reply.header('X-Lineup-Stage-Check',stageCheckKey({tournamentId:id,providerTeamId:binding.providerTeamId},
        catalogue.requestId,binding.teamId,binding.revision,revision));
      }
     }
     return binding;
    }
    if(action==='apply-archived-organization'&&typeof scope!=='string'){
     const body=ApplyStageOrganizationSchema.omit({rosterSha256:true}).parse(req.body);
     const rosterSha=archiveRosterSha(scope.tournamentId),proof=reviewedStageOrganization(scope.tournamentId,scope.teamId);
     if(!rosterSha||!proof||body.externalTeamId!==proof.externalTeamId||body.evidenceSha256!==proof.evidenceSha256)throw new RosterCatalogueError('conflict');
     return await service.repository.applyStageOrganization(owner,scope.tournamentId,scope.teamId,{archivedRosterSha256:rosterSha},body.requestId,proof);
    }
    if(action==='apply-stage-organization'&&typeof scope!=='string'){
     return await service.applyStageOrganization(owner,scope,ApplyStageOrganizationSchema.parse(req.body));
    }
    if(action==='reset-stage-organization'&&typeof scope!=='string'){
     const {decisionId}=ResetTournamentOrganizationSchema.parse(req.body);
     return await service.repository.resetStageOrganization(owner,scope.tournamentId,scope.teamId,decisionId);
    }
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
    if(action==='steam-progress'&&typeof scope!=='string'){
     if(req.ownerSession?.role!=='owner')return reply.code(403).send({error:{code:'OWNER_REQUIRED'}});
     const {accounts,rosterSha256}=SteamRefreshRequest.parse(req.body);
     return await service.steamProgress(scope,rosterSha256,accounts);
    }
    if(action==='account-evidence'&&typeof scope!=='string'){
     if(req.ownerSession?.role!=='owner')return reply.code(403).send({error:{code:'OWNER_REQUIRED'}});
     const {accounts,rosterSha256,includeSides,includeAppearances}=AccountEvidenceRequest.parse(req.body);
     const report=await service.accountEvidence(scope,rosterSha256,accounts,archive,includeAppearances);
     if(!includeSides)for(const item of report.items)delete item.otherTeams;
     return report;
    }
    if(action==='tournament-maps'&&typeof scope!=='string'){
     if(req.ownerSession?.role!=='owner')return reply.code(403).send({error:{code:'OWNER_REQUIRED'}});
     z.object({}).strict().parse(req.body);
     return service.tournamentMaps(scope);
    }
    if(action==='map-organizations'&&typeof scope!=='string'){
     const {mapId,includePlayers}=TournamentMapOrganizationLookupSchema.parse(req.body);
     return await service.tournamentMapOrganizations(scope,mapId,includePlayers);
    }
    if(action==='prepare'){
     if(typeof scope==='string'){
      const {externalSearch}=RosterCataloguePrepareSchema.parse(req.body);
      return await service.prepare(owner,id,externalSearch??true);
     }
     const {editSaved,prepareHistory}=TournamentPreparationRequestSchema.parse(req.body);
     const preparationStartedAt=new Date().toISOString();
     const result=await service.prepareTournamentTeam(owner,scope,editSaved);
     const historyTeamId=result.stageOrganization?.decision?.localTeamId??(result.historyOrganization?.status==='confirmed'?result.historyOrganization.localTeamId:
      result.binding?.usable&&result.binding.source.team?.provider==='opendota'?result.binding.teamId:undefined);
     if(editSaved||!prepareHistory||!historyTeamId)return result;
     const needsEvidence=result.historyComparison===null||result.roleReadiness==='not_confirmed'||result.roleReadiness==='lineup_changed';
     let current:Awaited<ReturnType<HistoryRefreshService['prepareTournament']>>;
     try{
      current=await history.prepareTournament(owner,historyTeamId,needsEvidence);
     }catch{
      req.log.warn({teamId:historyTeamId},'Tournament history queue unavailable');
      return {...result,historyQueueUnavailable:true};
     }
     const run=current?.run;
     if(run?.finishedAt&&run.accepted>run.duplicates&&run.finishedAt>=preparationStartedAt){
      return {...await service.prepareTournamentTeam(owner,scope),history:current};
     }
     return current?{...result,history:current}:result;
    }
    if(action==='search'){const q=RosterCatalogueSearchSchema.parse(req.body);return await service.search(scope,q.kind,q.query);}
    return await service.apply(owner,scope,RosterCatalogueApplySchema.parse(req.body));
   }catch(e){
    if(e instanceof LineupTemplateError)return reply.code(409).send({error:{code:'LINEUP_CHANGED',requestId:req.id,
      message:'Роли или состав изменились. Перечитайте заявку и проверьте выбор.'}});
    if(e instanceof GeneralError)return reply.code(e.conflict?409:503).send({error:{code:e.conflict?'SHARED_LINEUP_CONFLICT':'SHARED_LINEUP_UNAVAILABLE',requestId:req.id,
     message:e.conflict?'Общая пятёрка уже изменилась. Перечитайте состав и проверьте аккаунты.':'Нет подтверждения от VPS. Повторите запрос после восстановления связи.'}});
    const code=e instanceof RosterCatalogueError?e.code:e instanceof RoleProfileQueryError?'conflict':e instanceof z.ZodError?'invalid':null;
    if(!code)throw e;return reply.code(code==='source_unavailable'?503:code==='invalid'?400:409).send({error:{code:'CATALOGUE_'+code.toUpperCase(),requestId:req.id,message:{
     invalid:'Выберите команду и пять разных аккаунтов из каталога источника.',conflict:'Сопоставление или данные аккаунтов изменились. Перечитайте связи и проверьте выбранные ID.',
     source_changed:'Заявка или каталог обновились. Обновите составы, перечитайте связи и повторите выбор.',source_unavailable:'Каталог источника пока недоступен или уже обновляется. Повторите поиск позже.'}[code]}});
   }
  }});
 }
}
