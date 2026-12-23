import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {digest} from './store.mjs';
import {inventory,scanLocal} from './replay-coverage.mjs';

const encode=x=>Buffer.from(JSON.stringify(x));
const fetchedAt='2026-01-02T00:00:00.000Z';
function fixture(id,host='replay413.dota2.com.cn'){
 const match={match_id:id,leagueid:'2',start_time:1767225600,duration:60,radiant_win:true,lobby_type:1,
  radiant_team_id:'11',dire_team_id:'12',cluster:413,replay_salt:1,replay_url:'http://'+host+'/570/'+id+'_1.dem.bz2',
  chat:[{text:'synthetic-private-chat-sentinel'}],players:Array.from({length:10},(_,i)=>({
   player_slot:i<5?i:128+i-5,account_id:String(1001+i),hero_id:i+1}))};
 const bytes=encode(match);
 return {match,bytes,row:{id,sha:digest(bytes),fetchedAt}};
}
test('deduplicates direct, embedded and reserialized responses by original digest and ID',()=>{
 const a=fixture('9001'),b=fixture('9002','replay413.valve.net'),c=fixture('9003');
 const audit=inventory([b.row,a.row]);
 const pack=encode([{body:a.bytes.toString()},{observation:{rawBody:b.bytes.toString()}},c.match]);
 audit.inspect(pack,'registry',digest(pack));
 audit.inspect(a.bytes,'pc1');
 audit.inspect(encode({rows:a.match}),'pc1');
 const report=audit.report();
 assert.deepEqual([report.scopeMaps,report.verified,report.registryVerified,report.pc1Verified],[2,2,2,1]);
 assert.equal(report.originals[0].proofs.length,2);
 assert.deepEqual(report.originals.map(x=>x.host),['replay413.dota2.com.cn','replay413.valve.net']);
 assert.doesNotMatch(JSON.stringify(report),/synthetic-private-chat|replay_salt|\.dem|radiant_win/);
 assert.equal(inventory([a.row,b.row]).report().scopeSha256,report.scopeSha256);
});
test('distinguishes a different revision, unsupported URL, absent URL and missing source',()=>{
 const a=fixture('9001'),b=fixture('9002','replay413.dota2.com.cn.fake'),c=fixture('9003'),d=fixture('9004');
 delete c.match.replay_url;
 const audit=inventory([a.row,b.row,{...c.row,sha:digest(encode(c.match))},d.row]);
 audit.inspect(encode({body:JSON.stringify({...a.match,duration:90}),sha256:a.row.sha}),'pc1');
 audit.inspect(b.bytes,'registry',b.row.sha);
 audit.inspect(encode(c.match),'pc1');
 const report=audit.report();
 assert.deepEqual([report.verified,report.exact,report.sameIdOnly,report.unlocated],[0,2,1,1]);
 assert.deepEqual(report.differentBytes,['9001']);
 assert.deepEqual(report.originals.map(x=>x.status),['unsupported_or_invalid','no_url']);
 audit.inspect(a.bytes,'pc1');
 assert.equal(audit.report().sameIdOnly,0);
});
test('refuses inconsistent scope or container, preserves exact original whitespace',()=>{
 const a=fixture('9001'),bytes=Buffer.concat([a.bytes,Buffer.from('\n')]);
 assert.throws(()=>inventory([a.row,a.row]),/ambiguous_scope/);
 const audit=inventory([{...a.row,sha:digest(bytes)}]);
 assert.throws(()=>audit.inspect(bytes,'registry',a.row.sha),/registry_digest/);
 assert.throws(()=>inventory([{...a.row,id:'9002'}]).inspect(a.bytes,'pc1'),/original_id_mismatch/);
 audit.inspect(a.bytes,'pc1');
 assert.equal(audit.report().verified,0);
 audit.inspect(encode({body:bytes.toString()}),'pc1');
 assert.equal(audit.report().verified,1);
});
test('never recovers a missing numeric salt from URL text',()=>{
 const a=fixture('9001');
 const bytes=encode({...a.match,replay_salt:null});
 const audit=inventory([{...a.row,sha:digest(bytes)}]);
 audit.inspect(bytes,'pc1');
 assert.equal(audit.report().originals[0].status,'missing_salt');
 assert.equal(audit.report().verified,0);
});
test('limits the local search to research archives and excludes sealed inputs',async()=>{
 const root=await mkdtemp(join(tmpdir(),'descriptive-archive-synthetic-'));
 try{
  const a=fixture('9001'),b=fixture('9002'),audit=inventory([a.row,b.row]);
  const dir=join(root,'v1-historical-collection-20260101','cache');
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,'map.json'),encode({rawBody:a.bytes.toString()}));
  await writeFile(join(dir,'bad.json'),'{"match_id":"9002"');
  await writeFile(join(dir,'sealed.json'),b.bytes);
  await writeFile(join(root,'other.json'),b.bytes);
  assert.deepEqual(await scanLocal(root,audit),{files:2,oversize:0,invalidJson:1});
  assert.deepEqual(audit.report().originals.map(x=>x.id),['9001']);
 }finally{await rm(root,{recursive:true,force:true});}
});
