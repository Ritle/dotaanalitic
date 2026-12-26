import {AccountFiveStateSchema,AccountFiveRolesWriteSchema,ResolvedAccountFiveSchema,type AccountFive,type ResolvedAccountFive} from '../../api/src/modules/upcoming/account-five-contract';
import {readCatalog} from './catalog';
import {ownerAuth} from './auth';
import type {AccountRoleReport} from '../../api/src/modules/upcoming/account-role-contract';
export type AccountFiveRetry={text:string;id:string};
const post=(body:unknown)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
export async function saveAccountRoles(path:string,value:Pick<AccountFive,'revision'>&{players:{accountId:string}[]},roles:Record<string,number>,
 retry:AccountFiveRetry,signal:AbortSignal):Promise<AccountFive>{
 const body={expectedRevision:value.revision,roles:value.players.map(p=>({accountId:p.accountId,rolePos:roles[p.accountId]})),confirmedByOwner:true};
 const text=JSON.stringify(body);if(retry.text!==text){retry.text=text;retry.id=crypto.randomUUID();}
 const request=AccountFiveRolesWriteSchema.parse({...body,requestId:retry.id});
 const state=await readCatalog(path+'/account-five-roles',AccountFiveStateSchema,signal,post(request));
 if(!state.current)throw Error('Не удалось подтвердить роли.');return state.current;
}
export function sameAccountRoles(value:Pick<AccountFive,'roles'>&{players:{accountId:string}[]},roles:Record<string,number>){
 return value.players.length===5&&value.roles?.length===5&&value.roles.every(p=>value.players.some(v=>v.accountId===p.accountId)&&roles[p.accountId]===p.rolePos);
}
export async function resolveSavedAccountFive(path:string,value:Pick<AccountFive,'revision'|'roles'>&{players:{accountId:string}[]},
 signal:AbortSignal):Promise<ResolvedAccountFive|null>{
 if(!value.roles)return null;
 const assignments=Object.fromEntries(value.roles.map(p=>[p.accountId,p.rolePos]));
 const resolved=await readCatalog(path+'/resolve-account-five',ResolvedAccountFiveSchema,signal,post({revision:value.revision}));
 if(resolved.revision!==value.revision||resolved.players.some(p=>!value.players.some(v=>v.accountId===p.accountId))||!sameAccountRoles(resolved,assignments))
  throw Error('Сохранённая пятёрка или роли изменились. Перечитайте состав.');
 return resolved;
}
export async function resolveAutomaticAccountFive(path:string,value:Pick<AccountFive,'revision'>&{players:{accountId:string}[]},
 roles:Record<string,number>,report:AccountRoleReport,signal:AbortSignal):Promise<ResolvedAccountFive>{
 const resolved=await readCatalog(path+'/resolve-account-five',ResolvedAccountFiveSchema,signal,post({revision:value.revision,automaticRoles:true}));
 if(resolved.revision!==value.revision||resolved.players.some(p=>!value.players.some(v=>v.accountId===p.accountId))||
  !sameAccountRoles(resolved,roles)||!resolved.automaticRoleReport||JSON.stringify(resolved.automaticRoleReport)!==JSON.stringify(report))
  throw Error('Автоматические роли или пятёрка изменились. Перечитайте состав.');
 return resolved;
}
export async function confirmAccountRoles(path:string,value:Pick<AccountFive,'revision'|'roles'>&{players:{accountId:string}[];automaticRoleReport?:AccountRoleReport},roles:Record<string,number>,
 retry:AccountFiveRetry,signal:AbortSignal):Promise<ResolvedAccountFive>{
 let revision=value.revision;
 if(value.automaticRoleReport||!sameAccountRoles(value,roles)){
  revision=(await saveAccountRoles(path,value,roles,retry,signal)).revision;
 }
 return readCatalog(path+'/resolve-account-five',ResolvedAccountFiveSchema,signal,post({revision}));
}
