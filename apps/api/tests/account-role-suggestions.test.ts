import {expect,test,vi} from 'vitest';
import {accountRoleFrequency,type RoleObservation,type RoleMap} from '../src/modules/upcoming/account-role-contract';
import {AccountRoleSource,parseRoleMaps} from '../src/modules/upcoming/account-role-source';
import {sampleRoleMaps} from '../src/modules/upcoming/account-role-service';
const at='2026-12-26T12:00:00.000Z',ids=['100','101','102','103','104'];
const map=(id=1):RoleMap=>({id:String(id),leagueId:'2',startedAt:new Date(Date.parse(at)-id*3600000).toISOString(),players:Array.from({length:10},(_,i)=>({accountId:String(100+i),heroId:i+1,slot:i<5?i:i+123}))});
const observation=(id=1,positions=[1,2,3,4,5]):RoleObservation=>({map:map(id),roles:ids.map((accountId,i)=>({accountId,rolePos:positions[i]!})),fetchedAt:at,sha256:'a'.repeat(64)});
const report=(rows:RoleObservation[])=>accountRoleFrequency(ids,1,rows,at,rows.length);
const body=(maps:RoleMap[],mutate?:(value:Record<string,unknown>)=>void)=>{
 const data=Object.fromEntries(maps.map((m,i)=>['m'+i,{id:Number(m.id),startDateTime:Date.parse(m.startedAt)/1000,leagueId:2,
  players:m.players.map((p,i)=>({steamAccountId:Number(p.accountId),heroId:p.heroId,isRadiant:p.slot<128,position:'POSITION_'+(i%5+1)}))}]));
 mutate?.(data);return JSON.stringify({data});
};
test('one swapped map does not veto the unique most frequent role',()=>{
 const r=report([observation(1),observation(2),observation(3,[2,1,3,4,5])]);
 expect(r.status).toBe('ready');expect(r.players.map(p=>p.rolePos)).toEqual([1,2,3,4,5]);
 expect(r.players[0]).toMatchObject({scope:'exact_five',n:3,topCount:2,distribution:[2,1,0,0,0]});
});
test('unique mode may be less than half; ties remain unresolved',()=>{
 const r=report([observation(1),observation(2),observation(3),observation(4,[2,1,3,4,5]),observation(5,[2,1,3,4,5]),observation(6,[3,2,1,4,5]),observation(7,[3,2,1,4,5])]);
 expect(r.players[0]).toMatchObject({rolePos:1,topCount:3,n:7});
 expect(report([observation(1),observation(2,[2,1,3,4,5])]).players[0]).toMatchObject({rolePos:null,reasons:['small_sample','tie']});
});
test('no remaining-role assignment when two individual modes collide',()=>{
 const r=report([observation(1,[1,2,3,4,5]),observation(2,[1,2,3,4,5]),observation(3,[2,1,3,4,5]),observation(4,[3,1,2,4,5]),observation(5,[4,1,3,2,5])]);
 expect(r.status).toBe('partial');expect(r.players[0]!.reasons).toContain('duplicate_role');expect(r.players[1]!.reasons).toContain('duplicate_role');
});
test('prefer three current-five maps over older other-roster history',()=>{
 const others=Array.from({length:6},(_,i)=>observation(i+4,[2,1,3,4,5]));
 for(const r of others)r.map.players[4]!.accountId='999';
 const r=report([observation(1),observation(2),observation(3),...others]);
 expect(r.players[0]).toMatchObject({rolePos:1,scope:'exact_five',n:3});
 expect(report(others).players[0]).toMatchObject({rolePos:2,scope:'player_history',n:6});
});
test('deduplicate identical maps, exclude conflicts and out-of-window observations',()=>{
 const duplicate=observation(),changed=observation(2,[2,1,3,4,5]);
 const future=observation(3);future.map.startedAt=at;
 const old=observation(4);old.map.startedAt='2026-10-01T00:00:00.000Z';
 const fetchedFuture=observation(5);fetchedFuture.fetchedAt='2026-12-27T00:00:00.000Z';
 expect(report([duplicate,duplicate,observation(2),changed,future,old,fetchedFuture]).players[0]).toMatchObject({n:1,reasons:['small_sample']});
 expect(report([]).players[0]).toMatchObject({n:0,rolePos:null,topCount:0});
});
test('sample bounds and five identity preservation do not depend on array/side order',()=>{
 const many=Array.from({length:40},(_,i)=>map(i+1));
 expect(sampleRoleMaps(many,ids).map(m=>m.id)).toEqual(many.slice(0,20).map(m=>m.id));
 const rows=[observation(1),observation(2),observation(3)];
 for(const r of rows)for(const p of r.map.players)p.slot=p.slot<128?p.slot+128:p.slot-128;
 expect(report(rows).status).toBe('ready');
});
test('source verifies all ten accounts, heroes, sides, league and start',()=>{
 const m=map();expect(parseRoleMaps(body([m]),[m],at)).toHaveLength(1);
 for(const key of ['leagueId','startDateTime','id'])expect(parseRoleMaps(body([m],d=>{(d.m0 as Record<string,unknown>)[key]=999;}),[m],at)).toEqual([]);
 const wrong=map();wrong.players[0]!.heroId=999;expect(parseRoleMaps(body([m]),[wrong],at)).toEqual([]);
 wrong.players[0]!.heroId=1;wrong.players[0]!.slot=128;expect(parseRoleMaps(body([m]),[wrong],at)).toEqual([]);
 expect(()=>parseRoleMaps('{"data":{},"errors":[{}]}',[m],at)).toThrow('source_schema_invalid');
});
test('duplicate provider roles make that side unknown, not forced into a permutation',()=>{
 const raw=JSON.parse(body([map()]));raw.data.m0.players[1].position='POSITION_1';
 const parsed=parseRoleMaps(JSON.stringify(raw),[map()],at);
 expect(parsed[0]!.roles.slice(0,5).every(p=>p.rolePos===null)).toBe(true);
});
test('batch cache deduplicates concurrent requests and failures; no retry storm',async()=>{
 const budget={beforeRequest:vi.fn(async()=>{}),observe:vi.fn(async()=>{})};
 const fetcher=vi.fn(async()=>new Response(body([map()])));
 const source=new AccountRoleSource('synthetic-secret',budget,fetcher);
 await Promise.all([source.read([map()]),source.read([map()])]);await source.read([map()]);
 expect(fetcher).toHaveBeenCalledTimes(1);expect(budget.beforeRequest).toHaveBeenCalledTimes(1);
 const denied=vi.fn(async()=>new Response('private provider text',{status:429,headers:{'retry-after':'120'}}));
 const limited=new AccountRoleSource('synthetic-secret',budget,denied);
 expect(await limited.read([map()])).toEqual({rows:[],reason:'source_rate_limited'});await limited.read([map()]);
 expect(denied).toHaveBeenCalledTimes(1);expect(budget.observe).toHaveBeenLastCalledWith(429,120000,expect.any(Headers));
});
