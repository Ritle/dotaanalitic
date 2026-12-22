import {createHash} from 'node:crypto';
import {readFileSync,statSync} from 'node:fs';
import {z} from 'zod';
import {MapSteam32Schema,type RosterCatalogueCandidate} from '@dota/contracts';
import {discoveryQuery} from '@dota/ingestion';
import bundled from './liquipedia-player-ids.json' with {type:'json'};

export const playerIdSource='https://liquipedia.net/dota2/Module:IngameID/data';
const snapshot=z.object({
 source:z.literal(playerIdSource),license:z.literal('CC-BY-SA-3.0'),
 checkedAt:z.iso.datetime({precision:3}),
 players:z.array(z.object({
  name:z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}]+$/u),accountId:MapSteam32Schema
 }).strict()).min(1).max(50000)
}).strict();

// A professional name is only a way to discover a numeric profile. This
// directory has no provider-player IDs, ownership, team or role information.
export function playerIdDirectory(input:unknown,now=new Date().toISOString()){
 const data=snapshot.parse(input);
 if(data.checkedAt>now)throw Error('future_player_directory');
 const sha256=createHash('sha256').update(JSON.stringify(data)).digest('hex');
 const names=new Map<string,Map<string,string>>();
 for(const {accountId,name} of data.players){
  const key=discoveryQuery(name);
  if(!key)throw Error('empty_player_name');
  const ids=names.get(key)??new Map<string,string>();
  if(!ids.has(accountId))ids.set(accountId,name);
  names.set(key,ids);
 }
 function find(query:string):RosterCatalogueCandidate[]{
   const hits=names.get(discoveryQuery(query));
   if(!hits)return [];
   return [...hits].map(([id,name])=>({id,name,teamId:null,teamName:null,discovery:true,
    liquipedia:{checkedAt:data.checkedAt,sha256}}));
 }
 return {
  sha256,checkedAt:data.checkedAt,size:names.size,find,
  suggestions(query:string){
   const exact=find(query),key=discoveryQuery(query);
   if(!exact.length||key.length<4)return exact;
   // Keep the actual spelling. A trailing underscore can distinguish two
   // different players. Only surface the alternative alongside an exact hit.
   const other=find(key.endsWith('_')?key.slice(0,-1):key+'_');
   return [...exact,...other.filter(o=>!exact.some(p=>p.id===o.id)).map(o=>({...o,
    reason:'Похожий ник с другим написанием. Сверьте ID по карте команды.'}))];
  }
 };
}

function loadDirectory(path:string|undefined){
 if(path){
  try{
   const file=statSync(path);
   if(!file.isFile()||file.size>8*1024*1024)throw Error('invalid_player_directory');
   return playerIdDirectory(JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,'')));
  }catch{
   process.emitWarning('Invalid LIQUIPEDIA_PLAYER_IDS_FILE. Using the bundled player directory.');
  }
 }
 return playerIdDirectory(bundled);
}
export const professionalNames=loadDirectory(process.env.LIQUIPEDIA_PLAYER_IDS_FILE);
