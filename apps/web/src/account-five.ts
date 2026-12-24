import {AccountFiveStateSchema,AccountFiveRolesWriteSchema,ResolvedAccountFiveSchema,type AccountFive,type ResolvedAccountFive} from '../../api/src/modules/upcoming/account-five-contract';
import {readCatalog} from './catalog';
import {ownerAuth} from './auth';
export type AccountFiveRetry={text:string;id:string};
export function sameAccountRoles(value:Pick<AccountFive,'roles'>&{players:{accountId:string}[]},roles:Record<string,number>){
 return value.players.length===5&&value.roles?.length===5&&value.roles.every(p=>value.players.some(v=>v.accountId===p.accountId)&&roles[p.accountId]===p.rolePos);
}
export async function confirmAccountRoles(path:string,value:Pick<AccountFive,'revision'|'roles'>&{players:{accountId:string}[]},roles:Record<string,number>,
 retry:AccountFiveRetry,signal:AbortSignal):Promise<ResolvedAccountFive>{
 const post=(body:unknown)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
 let revision=value.revision;
 if(!sameAccountRoles(value,roles)){
  const body={expectedRevision:revision,roles:value.players.map(p=>({accountId:p.accountId,rolePos:roles[p.accountId]})),confirmedByOwner:true};
  const text=JSON.stringify(body);if(retry.text!==text){retry.text=text;retry.id=crypto.randomUUID();}
  const request=AccountFiveRolesWriteSchema.parse({...body,requestId:retry.id});
  const state=await readCatalog(path+'/account-five-roles',AccountFiveStateSchema,signal,post(request));
  if(!state.current)throw Error('Не удалось подтвердить роли.');revision=state.current.revision;
 }
 return readCatalog(path+'/resolve-account-five',ResolvedAccountFiveSchema,signal,post({revision}));
}
