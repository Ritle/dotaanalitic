import {expect,it} from 'vitest';
import {pairInput} from '../../../tests/helpers/hero-matchups';
import {readPendingLiveDraft,rememberPendingLiveDraft,forgetPendingLiveDraft} from '../src/live-draft-recovery';
const owner='00000000-0000-4000-8000-000000000001',other='00000000-0000-4000-8000-000000000002';
const id='00000000-0000-4000-8000-000000000003',next='00000000-0000-4000-8000-000000000004';
function tab(){
 const items=new Map<string,string>();
 return {items,getItem:(k:string)=>items.get(k)??null,setItem:(k:string,v:string)=>{items.set(k,v);},removeItem:(k:string)=>{items.delete(k);}};
}
it('restores a validated snapshot for the same owner and match after form edits',()=>{
 const store=tab(),input=pairInput();
 expect(rememberPendingLiveDraft(store,owner,'70001',id,input)).toBe(true);
 input.draft!.assignments[0]!.heroId=12;
 expect(readPendingLiveDraft(store,owner,'70001')!.input.draft!.assignments[0]!.heroId).toBe(1);
 expect(rememberPendingLiveDraft(store,owner,'70001',id,input)).toBe(true);
 expect(readPendingLiveDraft(store,owner,'70001')!.input.draft!.assignments[0]!.heroId).toBe(1);
});
it('does not expose another owner or match or erase a different pending operation',()=>{
 const store=tab();rememberPendingLiveDraft(store,owner,'70001',id,pairInput());
 expect(readPendingLiveDraft(store,other,'70001')).toBeNull();
 expect(readPendingLiveDraft(store,owner,'70002')).toBeNull();
 expect(rememberPendingLiveDraft(store,owner,'70001',next,pairInput())).toBe(false);
 forgetPendingLiveDraft(store,owner,'70001',next);
 expect(readPendingLiveDraft(store,owner,'70001')!.id).toBe(id);
 forgetPendingLiveDraft(store,owner,'70001',id);
 expect(readPendingLiveDraft(store,owner,'70001')).toBeNull();
});
it('rejects broken, oversized, unscoped or invalid data before it can be replayed',()=>{
 for(const bad of ['{','null','[]','x'.repeat(65537)]){
  const store=tab();rememberPendingLiveDraft(store,owner,'70001',id,pairInput());
  store.items.set([...store.items.keys()][0]!,bad);
  expect(readPendingLiveDraft(store,owner,'70001')).toBeNull();
 }
 for(const change of [{ownerId:other},{matchId:'70002'},{id:'invalid'},{version:2},{csrfToken:'do-not-store'},
  {input:{...pairInput(),confirmedByOwner:false}},{input:{...pairInput(),draft:undefined}}]){
  const store=tab();rememberPendingLiveDraft(store,owner,'70001',id,pairInput());
  const key=[...store.items.keys()][0]!,row=JSON.parse(store.items.get(key)!);
  store.items.set(key,JSON.stringify({...row,...change}));
  expect(readPendingLiveDraft(store,owner,'70001')).toBeNull();
 }
});
it('keeps in-page saving available when tab storage is unavailable or full',()=>{
 const denied={getItem:()=>{throw Error('denied');},setItem:()=>{throw Error('full');},removeItem:()=>{throw Error('denied');}};
 expect(readPendingLiveDraft(denied,owner,'70001')).toBeNull();
 expect(rememberPendingLiveDraft(denied,owner,'70001',id,pairInput())).toBe(false);
 expect(rememberPendingLiveDraft(null,owner,'70001',id,pairInput())).toBe(false);
 expect(()=>forgetPendingLiveDraft(denied,owner,'70001',id)).not.toThrow();
 expect(rememberPendingLiveDraft(tab(),'invalid','70001',id,pairInput())).toBe(false);
});
