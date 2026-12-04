import type {FastifyInstance} from 'fastify';
import {ResearchBO3SummarySchema} from '../../../../../packages/contracts/dist/journal/research-bo3.js';
import {readDl30Summary} from '../../../../../tools/research/read-dl30-journal.mjs';

export function registerResearchBO3(app:FastifyInstance,registryUrl?:string){
  app.get('/api/v1/forecast-journal/research-bo3',async (request,reply)=>{
    if(request.ownerSession?.role!=='owner')
      return reply.code(403).send({error:{code:'OWNER_REQUIRED',message:'Журнал исследований доступен владельцу.',requestId:request.id}});
    if(!registryUrl)return {status:'unavailable',reason:'not_configured'};
    try {
      const summary=ResearchBO3SummarySchema.parse(await readDl30Summary(registryUrl));
      return {status:'available',summary};
    } catch {
      request.log.warn({event:'research_bo3_read_failed'});
      return {status:'unavailable',reason:'source_unavailable'};
    }
  });
}
