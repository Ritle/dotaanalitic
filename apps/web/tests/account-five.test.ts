import {afterEach,expect,test,vi} from 'vitest';
vi.mock('../src/catalog',()=>({readCatalog:vi.fn()}));
vi.mock('../src/auth',()=>({ownerAuth:{value:{csrfToken:'synthetic-csrf'}}}));
import {readCatalog} from '../src/catalog';
import {confirmAccountRoles,sameAccountRoles,saveAccountRoles,resolveSavedAccountFive,resolveAutomaticAccountFive} from '../src/account-five';
import {syntheticRoleReport} from '../../../tests/helpers/account-role-report';
const read=vi.mocked(readCatalog),players=Array.from({length:5},(_,i)=>({accountId:String(1001+i)}));
const roles=players.map((p,i)=>({...p,rolePos:i+1})),assignments=Object.fromEntries(roles.map(p=>[p.accountId,p.rolePos]));
afterEach(()=>vi.resetAllMocks());

test('ready statistical roles opt in to resolve without confirmation, and reject changed evidence',async()=>{
 const value={revision:1,players},report=syntheticRoleReport(players.map(p=>p.accountId));
 const resolved={...value,roles,automaticRoleReport:report},signal=new AbortController().signal;
 read.mockResolvedValueOnce(resolved);
 expect(await resolveAutomaticAccountFive('upcoming/test',value,assignments,report,signal)).toEqual(resolved);
 expect(JSON.parse(read.mock.calls[0]![3]!.body as string)).toEqual({revision:1,automaticRoles:true});
 for(const result of [{...resolved,revision:2},{...resolved,automaticRoleReport:undefined},
  {...resolved,automaticRoleReport:{...report,checkedAt:'2026-01-01T00:00:00.000Z'}},
  {...resolved,roles:roles.map(p=>({...p,rolePos:6-p.rolePos}))}]){
  read.mockResolvedValueOnce(result);
  await expect(resolveAutomaticAccountFive('upcoming/test',value,assignments,report,signal)).rejects.toThrow('изменились');
 }
 expect(read.mock.calls.every(c=>c[0].endsWith('/resolve-account-five'))).toBe(true);
});
test('explicitly confirming automatic roles writes an owner decision even when positions are unchanged',async()=>{
 const report=syntheticRoleReport(players.map(p=>p.accountId));
 read.mockResolvedValueOnce({current:{revision:2}}).mockResolvedValueOnce({revision:2,players,roles});
 await confirmAccountRoles('upcoming/test',{revision:1,players,roles,automaticRoleReport:report},assignments,{text:'',id:''},new AbortController().signal);
 expect(read.mock.calls.map(c=>c[0])).toEqual(['upcoming/test/account-five-roles','upcoming/test/resolve-account-five']);
 expect(JSON.parse(read.mock.calls[0]![3]!.body as string)).toMatchObject({confirmedByOwner:true,expectedRevision:1});
});

test('preparation saves roles without resolving local players or applying to a match',async()=>{
 const current={revision:2,players,roles};read.mockResolvedValue({current});
 expect(await saveAccountRoles('upcoming/test',{revision:1,players},assignments,{text:'',id:''},new AbortController().signal)).toEqual(current);
 expect(read).toHaveBeenCalledTimes(1);expect(read.mock.calls[0]![0]).toBe('upcoming/test/account-five-roles');
 expect(JSON.parse(read.mock.calls[0]![3]!.body as string)).toMatchObject({expectedRevision:1,roles,confirmedByOwner:true});
});

test('a rejected role revision preserves the selection and retry key',async()=>{
 const draft={revision:1,players},retry={text:'',id:''},signal=new AbortController().signal;
 read.mockRejectedValue(Error('conflict'));
 await expect(saveAccountRoles('upcoming/test',draft,assignments,retry,signal)).rejects.toThrow('conflict');
 const request=read.mock.calls[0]![3]!.body;
 await expect(saveAccountRoles('upcoming/test',draft,assignments,retry,signal)).rejects.toThrow('conflict');
 expect(read.mock.calls[1]![3]!.body).toBe(request);expect(draft.revision).toBe(1);
});
test('only exact account roles can be reused; map order is not a role assignment',()=>{
 expect(sameAccountRoles({players},assignments)).toBe(false);
 expect(sameAccountRoles({players:[...players].reverse(),roles},assignments)).toBe(true);
 expect(sameAccountRoles({players:[...players.slice(1),{accountId:'1999'}],roles},assignments)).toBe(false);
});
test('already confirmed roles read the current revision without another write',async()=>{
 read.mockResolvedValue({revision:2});
 await confirmAccountRoles('upcoming/test',{revision:2,players,roles},assignments,{text:'',id:''},new AbortController().signal);
 expect(read).toHaveBeenCalledTimes(1);expect(read.mock.calls[0]![0]).toBe('upcoming/test/resolve-account-five');
 expect(JSON.parse(read.mock.calls[0]![3]!.body as string)).toEqual({revision:2});
});
test('a lost resolve response retries the same role write key and preserves the draft',async()=>{
 const draft={revision:1,players},retry={text:'',id:''},signal=new AbortController().signal;
 read.mockResolvedValueOnce({current:{revision:2}}).mockRejectedValueOnce(Error('connection lost'));
 await expect(confirmAccountRoles('upcoming/test',draft,assignments,retry,signal)).rejects.toThrow('connection lost');
 const first=JSON.parse(read.mock.calls[0]![3]!.body as string);
 read.mockResolvedValueOnce({current:{revision:2}}).mockResolvedValueOnce({revision:2});
 await confirmAccountRoles('upcoming/test',draft,assignments,retry,signal);
 expect(JSON.parse(read.mock.calls[2]![3]!.body as string)).toEqual(first);
 expect(draft.revision).toBe(1);expect(first.roles).toEqual(roles);
});
test('unknown or duplicate positions cannot be sent as confirmation',async()=>{
 await expect(confirmAccountRoles('upcoming/test',{revision:1,players},{}, {text:'',id:''},new AbortController().signal)).rejects.toThrow();
 expect(read).not.toHaveBeenCalled();
});

test('automatic application requires saved roles and never submits a role confirmation',async()=>{
 const signal=new AbortController().signal;
 expect(await resolveSavedAccountFive('upcoming/test',{revision:2,players},signal)).toBeNull();
 expect(read).not.toHaveBeenCalled();
 const resolved={revision:2,players,roles};read.mockResolvedValue(resolved);
 expect(await resolveSavedAccountFive('upcoming/test',{revision:2,players,roles},signal)).toEqual(resolved);
 expect(read).toHaveBeenCalledTimes(1);
 expect(read.mock.calls[0]![0]).toBe('upcoming/test/resolve-account-five');
 expect(JSON.parse(read.mock.calls[0]![3]!.body as string)).toEqual({revision:2});
});

test('automatic application refuses a different revision, account set or role assignment',async()=>{
 const value={revision:2,players,roles},signal=new AbortController().signal;
 for(const result of [
  {...value,revision:3},
  {...value,players:[...players.slice(1),{accountId:'1999'}]},
  {...value,roles:roles.map(p=>({...p,rolePos:6-p.rolePos}))},
  {...value,roles:undefined},
 ]){
  read.mockResolvedValueOnce(result);
  await expect(resolveSavedAccountFive('upcoming/test',value,signal)).rejects.toThrow('Сохранённая пятёрка или роли изменились');
 }
 expect(read.mock.calls.every(c=>c[0].endsWith('/resolve-account-five'))).toBe(true);
});
