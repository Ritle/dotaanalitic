import {expect,test,vi} from 'vitest';
import {SteamAliasClient} from '../src/valve/steam-aliases.js';

function setup(status=200,body:unknown=[{newname:'Old',timechanged:'Jan 2 @ 8pm'}],redirect=false){
 const budget={claim:vi.fn(async()=>({allowed:true,retryAfterMs:0,period:null})),observe:vi.fn(async()=>{})};
 const request=vi.fn(async (url:URL|RequestInfo,init?:RequestInit)=>{
  const response=new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json; charset=utf-8','retry-after':'80'}});
  Object.defineProperty(response,'url',{value:redirect?'https://example.org':String(url)});
  return response;
 });
 return {budget,request,client:new SteamAliasClient(budget,request)};
}
test('uses numeric Steam64 only, no cookies or redirects, shares concurrent reads, adds at most one new account per call',async()=>{
 const {client,request,budget}=setup();
 const [first,again]=await Promise.all([client.lookup(['200','201']),client.lookup(['200','200'])]);
 expect(first).toEqual(again);
 expect(first).toMatchObject([{accountId:'200',names:['Old']}]);
 expect(request).toHaveBeenCalledTimes(1);
 expect(request.mock.calls[0]?.[0]).toBe('https://steamcommunity.com/profiles/76561197960265928/ajaxaliases/');
 expect(request.mock.calls[0]?.[1]).toMatchObject({credentials:'omit',redirect:'manual'});
 expect(await client.lookup(['200','201'])).toHaveLength(2);
 expect(await client.lookup(['201'])).toHaveLength(1);
 expect(budget.claim).toHaveBeenCalledTimes(2);
 await expect(client.lookup(['../200'])).rejects.toThrow();
 expect(request).toHaveBeenCalledTimes(2);
});
test('empty public history is cached for one hour and can expire',async()=>{
 vi.useFakeTimers();
 try{
  const {client,request}=setup(200,[]);
  expect(await client.lookup(['200'])).toMatchObject([{accountId:'200',names:[]}]);
  await client.lookup(['200']);
  expect(request).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(3600000);
  await client.lookup(['200']);
  expect(request).toHaveBeenCalledTimes(2);
 }finally{vi.useRealTimers();}
});
test('does not request when quota is exhausted and propagates Retry-After to the provider budget',async()=>{
 const {client,request,budget}=setup(429,[]);
 budget.claim.mockResolvedValueOnce({allowed:false,retryAfterMs:90000,period:null});
 expect(await client.lookup(['200'])).toEqual([]);
 expect(request).not.toHaveBeenCalled();
 expect(await client.lookup(['200'])).toEqual([]);
 expect(budget.observe).toHaveBeenCalledWith(429,80000,{minute:null,day:null,month:null});
 expect(request).toHaveBeenCalledTimes(1);
});
test('rejects another endpoint, too many aliases, oversized or malformed responses and isolates outages',async()=>{
 for(const bad of [setup(200,undefined,true),setup(200,Array(11).fill({newname:'foo',timechanged:'now'})),
  setup(200,'x'.repeat(17000)),setup(200,[{name:'bad'}])]){
  expect(await bad.client.lookup(['200'])).toEqual([]);
 }
 const {client,request}=setup();
 await client.lookup(['200']);
 request.mockRejectedValueOnce(new Error('timeout'));
 expect(await client.lookup(['201','200'])).toMatchObject([{accountId:'200'}]);
 expect(await client.lookup(['201','202'])).toMatchObject([{accountId:'202'}]);
 expect(request).toHaveBeenCalledTimes(3);
});
