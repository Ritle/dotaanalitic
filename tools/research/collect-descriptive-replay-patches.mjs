// Explicit, bounded local archive maintenance. Never uses the working DATABASE_URL as its target.
import assert from 'node:assert/strict';
import {open} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {collectNextReplayPatch} from '../../apps/worker/dist/replay-patch.js';
import {readReplayHeader} from '../../apps/worker/dist/replay-header.js';
const [output,...extra]=process.argv.slice(2);
assert(output&&extra.length===0,'Usage: node --env-file=.env tools/research/collect-descriptive-replay-patches.mjs NEW_REPORT.jsonl');
const url=new URL(process.env.DESCRIPTIVE_HISTORY_DATABASE_URL);
assert.equal(url.pathname,'/dota_dl30_descriptive_isolated','Only the reviewed isolated DL30 archive is allowed');
assert(['localhost','127.0.0.1'].includes(url.hostname),'Only the local isolated archive is allowed');
const file=await open(output,'wx'),db=createDatabase(url.href);
const record=async row=>{await file.write(JSON.stringify({...row,recordedAt:new Date().toISOString()})+'\n');await file.sync();};
try{
 // Queue URLs were validated against the accepted OpenDota receipts by the importer.
 const scope=(await sql`SELECT count(*)::int total,count(*) FILTER(WHERE e.opendota_league_id=20635)::int dl30
 FROM matches m LEFT JOIN leagues e ON e.id=m.league_id`.execute(db)).rows[0];
 assert.equal(scope.dl30,52);
 const tasks=(await sql`SELECT l.match_id::text,l.attempts,l.status FROM replay_patch_lookup l
 JOIN matches m ON m.id=l.match_id JOIN leagues e ON e.id=m.league_id
 WHERE e.opendota_league_id=20635 ORDER BY l.match_id`.execute(db)).rows;
 assert.equal(tasks.length,52);
 await record({kind:'start',format:'descriptive-replay-patch-run-v1',scope,attemptBudget:52,tasks});
 for(let i=0;i<52;i++){
  const result=await collectNextReplayPatch(db,async link=>{
   const header=await readReplayHeader(link);
   await record({kind:'header',source:link,...header});
   return header;
  },tasks.map(t=>t.match_id));
  await record({kind:'attempt',index:i,result});
  console.log(JSON.stringify({index:i,result}));
  if(result==='idle')break;
  await delay(2000);
 }
 const rows=(await sql`SELECT l.match_id::text,l.status,l.attempts,l.server_version,l.header_sha256,l.fetched_at,
 r.patch_label,r.reviewed_at,r.evidence_ref FROM replay_patch_lookup l
 LEFT JOIN reviewed_map_patch r ON r.match_id=l.match_id
 WHERE l.match_id=ANY(${tasks.map(t=>t.match_id)}::bigint[]) ORDER BY l.match_id`.execute(db)).rows;
 await record({kind:'complete',rows});
 console.log(JSON.stringify({maps:rows.length,confirmed:rows.filter(r=>r.patch_label).length}));
}finally{await db.destroy();await file.close();}
