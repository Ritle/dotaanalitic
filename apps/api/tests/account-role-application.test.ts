import {expect,test} from 'vitest';
import {automaticAccountRoles} from '../src/modules/upcoming/account-role-application';
import {accountRoleFrequency,type RoleObservation} from '../src/modules/upcoming/account-role-contract';
const ids=['101','102','103','104','105'],at='2026-12-26T12:00:00.000Z';
const observations:RoleObservation[]=Array.from({length:3},(_,i)=>({
 map:{id:String(i+1),leagueId:'1',startedAt:'2026-12-25T12:00:00.000Z',players:ids.map((accountId,slot)=>({accountId,slot,heroId:slot+1}))},
 roles:ids.map((accountId,i)=>({accountId,rolePos:i+1})),fetchedAt:at,sha256:'a'.repeat(64)
}));
const report=()=>accountRoleFrequency(ids,7,observations,at,3);
test('only a complete report for the exact revision and account set supplies automatic positions',()=>{
 expect(automaticAccountRoles([...ids].reverse(),7,report())).toEqual([...ids].reverse().map(accountId=>({accountId,rolePos:ids.indexOf(accountId)+1})));
 expect(automaticAccountRoles(ids,8,report())).toBeNull();
 expect(automaticAccountRoles([...ids.slice(1),'999'],7,report())).toBeNull();
});
test('forged ready, ambiguous roles and incomplete source evidence remain unavailable',()=>{
 for(const change of [
  (r:ReturnType<typeof report>)=>{r.reason='shared_stale';},
  (r:ReturnType<typeof report>)=>{r.players[0]!.reasons=['tie'];},
  (r:ReturnType<typeof report>)=>{r.players[0]!.rolePos=2;},
  (r:ReturnType<typeof report>)=>{r.players[0]!.evidence.pop();},
  (r:ReturnType<typeof report>)=>{r.players[0]!.distribution=[2,1,0,0,0];},
  (r:ReturnType<typeof report>)=>{r.players[0]!.evidence[0]!.fetchedAt='2026-12-27T00:00:00.000Z';},
 ]){const r=report();change(r);expect(automaticAccountRoles(ids,7,r)).toBeNull();}
});
