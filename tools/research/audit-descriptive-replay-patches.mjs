import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
const [runPath,output,...extra]=process.argv.slice(2);
assert(runPath&&output&&!extra.length,'Usage: audit-descriptive-replay-patches.mjs RUN.jsonl NEW_REPORT.json');
const run=await readFile(runPath,'utf8'),headers=run.trim().split('\n').map(l=>JSON.parse(l)).filter(r=>r.kind==='header');
const url=new URL(process.env.DESCRIPTIVE_HISTORY_DATABASE_URL);
assert.equal(url.pathname,'/dota_dl30_descriptive_isolated');
const db=createDatabase(url.href);
try{
 const report=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  const maps=(await sql`SELECT m.id::text,l.cluster,l.salt::text,l.status,l.attempts,l.server_version,l.header_sha256,l.fetched_at,
   r.patch_label,r.reviewed_at,r.evidence_ref,b.evidence_ref build_evidence
   FROM matches m JOIN leagues e ON e.id=m.league_id
   JOIN replay_patch_lookup l ON l.match_id=m.id
   JOIN reviewed_map_patch r ON r.match_id=m.id AND r.server_version=l.server_version AND r.header_sha256=l.header_sha256
   JOIN reviewed_server_patch b ON b.server_version=l.server_version AND b.patch_label=r.patch_label
   WHERE e.opendota_league_id=20635 AND l.status='header_read' AND l.fetched_at<=r.reviewed_at
    AND r.evidence_ref='replay_patch_lookup/'||m.id||' '||b.evidence_ref ORDER BY m.id`.execute(tx)).rows;
  assert.equal(maps.length,52);assert.equal(headers.length,52);
  for(const row of maps){
   const source='http://replay'+row.cluster+'.valve.net/570/'+row.id+'_'+row.salt+'.dem.bz2';
   const found=headers.filter(h=>h.source===source);
   assert.equal(found.length,1);assert.equal(found[0].version,row.server_version);assert.equal(found[0].sha,row.header_sha256);
   assert.equal(row.patch_label,'7.42a');assert.equal(row.attempts,1);
  }
  const builds=(await sql`SELECT * FROM server_patch_archive_checks WHERE server_version IN (6999,7004,7005) ORDER BY server_version`.execute(tx)).rows;
  return {format:'descriptive-replay-patch-audit-v1',checkedAt:new Date().toISOString(),
   runSha256:createHash('sha256').update(run).digest('hex'),confirmedMaps:maps.length,
   maps:maps.map(({cluster,salt,...map})=>map),builds,
   boundaries:{descriptiveOnly:true,workingMatchImports:0,trainingExports:0,modelChanges:0},
   limitation:'Retrospective per-map evidence, not proof of information available before map start or full tournament coverage.'};
 });
 await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({confirmedMaps:report.confirmedMaps,patches:[...new Set(report.maps.map(m=>m.patch_label))],builds:[...new Set(report.maps.map(m=>m.server_version))]}));
}finally{await db.destroy();}
