import {expect,test} from 'vitest';
import {suggestedAccountRoles} from '../src/account-role-suggestions';
import {accountRoleFrequency,type RoleObservation} from '../../api/src/modules/upcoming/account-role-contract';
const at='2026-12-26T00:00:00.000Z',ids=['100','101','102','103','104'];
const current={revision:1,players:ids.map(accountId=>({accountId,name:accountId,profile:{source:'local' as const,fetchedAt:at,sha256:'a'.repeat(64)}}))};
const maps:RoleObservation[]=Array.from({length:3},(_,i)=>({map:{id:String(i+1),leagueId:'1',startedAt:'2026-12-25T00:00:00.000Z',players:ids.map((accountId,slot)=>({accountId,heroId:slot+1,slot}))},roles:ids.map((accountId,i)=>({accountId,rolePos:i+1})),fetchedAt:at,sha256:'a'.repeat(64)}));
test('prefill only untouched, unsaved exact account revision with five distinct supported modes',()=>{
 const report=accountRoleFrequency(ids,1,maps,at,3);
 expect(suggestedAccountRoles(current,report,{},false)).toEqual({'100':1,'101':2,'102':3,'103':4,'104':5});
 for(const draft of [{}, {'100':2}])expect(suggestedAccountRoles(current,report,draft,true)).toBeNull();
 expect(suggestedAccountRoles(current,report,{'100':2},false)).toBeNull();
 expect(suggestedAccountRoles({...current,revision:2},report,{},false)).toBeNull();
 expect(suggestedAccountRoles({...current,roles:ids.map((accountId,i)=>({accountId,rolePos:5-i}))},report,{},false)).toBeNull();
 expect(suggestedAccountRoles(current,{...report,status:'partial'}, {},false)).toBeNull();
 expect(suggestedAccountRoles(current,{...report,players:report.players.map(p=>({...p,accountId:'999'}))},{},false)).toBeNull();
});
