import type {FastifyInstance} from 'fastify';
import {CatalogIdSchema} from '@dota/contracts';
import {changeComparisonAccount,comparisonAccountCard,ComparisonAccountError,type Db} from '@dota/db';
import {AccountDecisionSchema,ComparisonAccountsSchema} from './comparison-accounts-contract.js';

export function registerComparisonAccounts(app:FastifyInstance,db:Db){
  app.route<{Params:{id:string}}>({method:['GET','POST'],url:'/api/v1/players/:id/comparison-accounts',
    handler:async(req,reply)=>{
      const id=CatalogIdSchema.safeParse(req.params.id);
      const action=AccountDecisionSchema.safeParse(req.body);
      if(!id.success || req.method==='POST'&&!action.success)
        return reply.code(400).send({error:{code:'VALIDATION_ERROR',message:'Проверьте Steam32 и HTTPS-ссылку на подтверждение.',requestId:req.id}});
      try{
        const result=req.method==='POST'&&action.success
          ? await changeComparisonAccount(db,id.data,req.ownerSession!.owner.id,action.data)
          : await comparisonAccountCard(db,id.data);
        if(!result)return reply.code(404).send({error:{code:'NOT_FOUND',message:'Игрок не найден.',requestId:req.id}});
        return ComparisonAccountsSchema.parse(result);
      }catch(error){
        if(!(error instanceof ComparisonAccountError))throw error;
        return reply.code(409).send({error:{code:'ACCOUNT_LINK_CONFLICT',message:error.message,requestId:req.id}});
      }
    }});
}
