import {writeFile,rename} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {collectNextReplayPatch} from '../../../apps/worker/dist/replay-patch.js';
import {readReplayHeader} from '../../../apps/worker/dist/replay-header.js';
import {reviewNextServerPatch} from '../../../apps/worker/dist/server-patch-review.js';
import {assertDestination} from './store.mjs';
// The shared worker generates a canonical Valve URL. Route only the exact
// alternate locator recorded at import, with the same bounded header reader.
export function archiveReplayReader(db,read=readReplayHeader){
 return async url=>{
  const parts=/^http:\/\/replay413\.valve\.net\/570\/([1-9]\d*)_([1-9]\d*)\.dem\.bz2$/.exec(url);
  if(!parts)return read(url);
  const [,id,salt]=parts;
  const origin=(await sql`SELECT host,salt::text FROM descriptive_replay_origins WHERE match_id=${id}`.execute(db)).rows[0];
  if(!origin)return read(url);
  if(origin.host!=='replay413.dota2.com.cn'||origin.salt!==salt)throw Error('replay_origin_conflict');
  return read('http://replay413.dota2.com.cn/570/'+id+'_'+salt+'.dem.bz2');
 };
}
export async function cycle(db,{collect=collectNextReplayPatch,review=reviewNextServerPatch,read=readReplayHeader}={}){
 await assertDestination(db);
 const build=await review(db),replay=await collect(db,archiveReplayReader(db,read));
 const counts=(await sql`SELECT count(*)::int maps,
  count(*) FILTER(WHERE p.match_id IS NOT NULL)::int reviewed,
  count(*) FILTER(WHERE l.status IN ('pending','retry'))::int pending
  FROM matches m LEFT JOIN replay_patch_lookup l ON l.match_id=m.id LEFT JOIN reviewed_map_patch p ON p.match_id=m.id`.execute(db)).rows[0];
 return {format:'descriptive-patch-cycle-v1',checkedAt:new Date().toISOString(),build,replay,...counts};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const db=createDatabase(process.env.DESCRIPTIVE_TARGET_URL);
 try{
  const result=await cycle(db),path=process.argv[2];
  if(path){await writeFile(path+'.next',JSON.stringify(result)+'\n',{mode:0o600});await rename(path+'.next',path);}
  console.log(JSON.stringify(result));
 }finally{await db.destroy();}
}
