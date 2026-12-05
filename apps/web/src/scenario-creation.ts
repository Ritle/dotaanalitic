import {ScenarioSnapshotSchema,type ScenarioInput} from '@dota/contracts';
import {CatalogRequestError,readCatalog} from './catalog';

export function unknownSaveOutcome(error:unknown){
  return error instanceof TypeError||(error instanceof CatalogRequestError&&error.status>=500);
}

export async function createScenario(requestId:string,input:ScenarioInput,csrfToken:string){
  const request={
    method:'POST',
    headers:{'content-type':'application/json','x-csrf-token':csrfToken},
    body:JSON.stringify({requestId,input}),
  };
  const send=()=>readCatalog('scenarios',ScenarioSnapshotSchema,new AbortController().signal,request);
  try{return await send();}catch(error){
    if(!unknownSaveOutcome(error))throw error;
    return send();
  }
}
