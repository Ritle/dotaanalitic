import {AuthResponseSchema,CatalogIdSchema,ScenarioInputSchema,type ScenarioInput} from '@dota/contracts';

type TabStorage=Pick<Storage,'getItem'|'setItem'|'removeItem'>;
export type PendingLiveDraft={version:1;ownerId:string;matchId:string;id:string;input:ScenarioInput};
const uuid=AuthResponseSchema.shape.owner.shape.id;
const prefix='dota-live-draft-pending-v1:';
const limit=65536;
const key=(ownerId:string,matchId:string)=>prefix+ownerId+':'+matchId;
function scope(ownerId:string,matchId:string){
 return uuid.safeParse(ownerId).success&&CatalogIdSchema.safeParse(matchId).success;
}
export function liveDraftTabStorage():TabStorage|null{
 try{return typeof sessionStorage==='undefined'?null:sessionStorage;}catch{return null;}
}
export function readPendingLiveDraft(storage:TabStorage|null,ownerId:string,matchId:string):PendingLiveDraft|null{
 if(!scope(ownerId,matchId))return null;
 try{
  const raw=storage?.getItem(key(ownerId,matchId));
  if(!raw||raw.length>limit)return null;
  const data:unknown=JSON.parse(raw);
  if(!data||typeof data!=='object'||Array.isArray(data))return null;
  const row=data as Record<string,unknown>;
  if(Object.keys(row).sort().join(',')!=='id,input,matchId,ownerId,version'||
   row.version!==1||row.ownerId!==ownerId||row.matchId!==matchId||!uuid.safeParse(row.id).success)return null;
  const input=ScenarioInputSchema.safeParse(row.input);
  if(!input.success||!input.data.draft)return null;
  return {version:1,ownerId,matchId,id:row.id as string,input:input.data};
 }catch{return null;}
}
export function rememberPendingLiveDraft(storage:TabStorage|null,ownerId:string,matchId:string,id:string,input:ScenarioInput):boolean{
 if(!storage||!scope(ownerId,matchId)||!uuid.safeParse(id).success)return false;
 try{
  const existing=readPendingLiveDraft(storage,ownerId,matchId);
  // Retain the original payload even if a later attempt edits the form.
  if(existing)return existing.id===id;
  const parsed=ScenarioInputSchema.safeParse(input);
  if(!parsed.success||!parsed.data.draft)return false;
  const value=JSON.stringify({version:1,ownerId,matchId,id,input:parsed.data});
  if(value.length>limit)return false;
  storage.setItem(key(ownerId,matchId),value);
  return true;
 }catch{return false;}
}
export function forgetPendingLiveDraft(storage:TabStorage|null,ownerId:string,matchId:string,id:string){
 try{
  if(readPendingLiveDraft(storage,ownerId,matchId)?.id===id)storage?.removeItem(key(ownerId,matchId));
 }catch{/* An acknowledged request may be safely checked again with the same ID. */}
}
