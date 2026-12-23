// Offline inventory. No replay downloads, enqueue, or storage of provider bodies.
import assert from 'node:assert/strict';
import {lstat,readFile,readdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../../packages/db/dist/index.js';
import {parseSource} from '../../../packages/ingestion/dist/index.js';
import {assertDestination,digest} from './store.mjs';
import {verifiedReplay} from './opendota.mjs';

const cap=32*1024*1024;
const hash=/^[a-f0-9]{64}$/;
export function inventory(scope){
 const byId=new Map(),byHash=new Map();
 for(const row of scope){
  assert(/^[1-9]\d*$/.test(row.id)&&hash.test(row.sha)&&!byId.has(row.id)&&!byHash.has(row.sha),'ambiguous_scope');
  byId.set(row.id,{...row,seen:new Set(),proofs:new Map()});
  byHash.set(row.sha,row.id);
 }
 function inspect(bytes,origin,container){
  assert(['registry','pc1'].includes(origin)&&Buffer.isBuffer(bytes)&&bytes.length<=cap);
  const key=digest(bytes);
  if(origin==='registry')assert.equal(key,container,'registry_digest');
  if(!byHash.has(key)&&!bytes.includes('replay_url')&&!bytes.includes('match_id'))return;
  function candidate(raw,doc){
   const id=String(doc?.match_id),row=byId.get(id);
   if(!row)return;
   if(digest(raw)!==row.sha){
    if(doc.replay_url)row.seen.add(origin);
    return;
   }
   const source={provider:'opendota',endpoint:'/matches/'+id,adapterVersion:'descriptive-archive-audit-v1',
    fetchedAt:row.fetchedAt,knownAt:null,payloadSha256:row.sha};
   const parsed=parseSource({rawBody:raw,source},id);
   assert(parsed.match,'invalid_original:'+id);
   const locator=verifiedReplay(doc,id);
   row.status=locator?'verified':!doc.replay_url?'no_url':doc.replay_salt==null?'missing_salt':'unsupported_or_invalid';
   row.host=locator?(locator.host??'replay'+locator.cluster+'.valve.net'):null;
   const proof={origin,containerSha256:key};
   if(!row.proofs.has(origin)||key<row.proofs.get(origin).containerSha256)row.proofs.set(origin,proof);
  }
  // An embedded string preserves the response. A JSON object qualifies only
  // if its serialized bytes reproduce the original digest exactly.
  function visit(o,depth){
   if(!o||typeof o!=='object'||depth>10)return;
   if('match_id' in o&&byId.has(String(o.match_id))){
    candidate(JSON.stringify(o),o);
    if('players' in o)return;
   }
   for(const [field,value] of Object.entries(o)){
    if(typeof value==='string'&&['body','rawBody','raw'].includes(field)&&value.includes('match_id')){
     let doc;try{doc=JSON.parse(value);}catch{continue;}
     candidate(value,doc);
    }else if(value&&typeof value==='object')visit(value,depth+1);
   }
  }
  const raw=bytes.toString('utf8');
  if(!byHash.has(key)){
   let scoped=false;
   for(const [id] of raw.matchAll(/[1-9]\d{0,18}/g))if(byId.has(id)){scoped=true;break;}
   if(!scoped)return;
  }
  let doc;
  try{doc=JSON.parse(raw);}catch{assert(!byHash.has(key),'invalid_original_json');return false;}
  if(byHash.has(key)){
   assert.equal(String(doc?.match_id),byHash.get(key),'original_id_mismatch');
   candidate(raw,doc);
  }else visit(doc,0);
  return true;
 }
 function report(){
  const rows=[...byId.values()].sort((a,b)=>a.id.localeCompare(b.id));
  const exact=rows.filter(x=>x.proofs.size),others=rows.filter(x=>!x.proofs.size&&x.seen.size);
  const verified=exact.filter(x=>x.status==='verified');
  const scopeSha256=digest(JSON.stringify(rows.map(x=>[x.id,x.sha])));
  return {scopeSha256,scopeMaps:rows.length,exact:exact.length,verified:verified.length,
   registryVerified:verified.filter(x=>x.proofs.has('registry')).length,
   pc1Verified:verified.filter(x=>x.proofs.has('pc1')).length,
   sameIdOnly:others.length,unlocated:rows.length-exact.length-others.length,
   originals:exact.map(x=>({id:x.id,sha256:x.sha,fetchedAt:x.fetchedAt,status:x.status,host:x.host,
    proofs:[...x.proofs.values()].sort((a,b)=>a.origin.localeCompare(b.origin))})),
   differentBytes:others.map(x=>x.id)};
 }
 return {inspect,report};
}

async function scopeRows(db){
 await assertDestination(db);
 const result=await sql`SELECT m.id::text, p.payload_sha256 sha, p.fetched_at
  FROM matches m JOIN provider_ingest_receipts p ON p.canonical_match_id=m.id
  JOIN descriptive_feed_allowed_maps a ON a.match_id=m.id
  WHERE m.is_pro IS TRUE AND m.ingest_state='accepted' AND p.provider='opendota' AND p.status='accepted'
   AND NOT EXISTS (SELECT 1 FROM replay_patch_lookup l WHERE l.match_id=m.id)
   AND EXISTS (SELECT 1 FROM descriptive_feed_items f WHERE f.match_id=m.id AND f.status IN ('imported','existing'))
  ORDER BY m.id`.execute(db);
 return result.rows.map(x=>({id:x.id,sha:x.sha,fetchedAt:x.fetched_at.toISOString()}));
}

async function registryScan(db,scope,audit){
 // Restrict candidate JSON containers server-side to the exposed IDs.
 const ids=scope.map(x=>x.id),hashes=scope.map(x=>x.sha);
 const packs=await sql`WITH candidates AS MATERIALIZED (
  SELECT sha256,body FROM research_artifacts WHERE octet_length(body) BETWEEN 1 AND ${cap}
   AND (sha256=ANY(${hashes}::text[]) OR (substring(body FROM 1 FOR 1) IN ('{','[')
    AND position(convert_to('replay_url','UTF8') IN body)>0)))
 SELECT sha256,body FROM candidates WHERE sha256=ANY(${hashes}::text[])
  OR EXISTS (SELECT 1 FROM regexp_matches(encode(body,'escape'),'/570/([1-9][0-9]+)_[0-9]+[.]dem','g') hit
             WHERE hit[1]=ANY(${ids}::text[]))`.execute(db);
 for(const p of packs.rows)assert(audit.inspect(p.body,'registry',p.sha256),'registry_invalid_json');
 return packs.rows.length;
}

const archive=/^(?:bo[135]-|dl30-|h3-|s304-|evaluation-details|shared-map|opendota|research-history|tournament-map|pc[12]-|history-|1win-|blast-|s3-01-e1-capture|v1-(?:historical|retest|release)-collection|descriptive-(?:locators|gap)-capture|epl-(?:monitor-preparation|protocol)|predator-|acl-apply|ken-|fissure-|[0-9]{10}[.-])/i;
const exclude=/tamper|test|secret|private|frozen|unrevealed|independent|sealed|credential|node_modules|^\./i;
export async function scanLocal(root,audit){
 const stats={files:0,oversize:0,invalidJson:0};
 assert((await lstat(root)).isDirectory(),'invalid_archive_root');
 async function scan(dir,depth){
  for(const entry of await readdir(dir,{withFileTypes:true})){
   const name=entry.name;
   if(exclude.test(name)||(!depth&&!archive.test(name))||entry.isSymbolicLink())continue;
   const file=join(dir,name);
   if(entry.isDirectory()&&depth<3){await scan(file,depth+1);continue;}
   if(!entry.isFile()||!/[.](json|body)$/i.test(name))continue;
   const meta=await lstat(file);
   if(!meta.isFile())continue;
   if(meta.size>cap){stats.oversize++;continue;}
   stats.files++;
   if(audit.inspect(await readFile(file),'pc1')===false)stats.invalidJson++;
  }
 }
 await scan(root,0);
 return stats;
}
async function main([output,...roots]){
 assert(output&&roots.length,'expected NEW_REPORT.json ARCHIVE_ROOT ...');
 assert(process.env.DESCRIPTIVE_HISTORY_DATABASE_URL&&process.env.RESEARCH_DATABASE_URL,'missing_source');
 const d=createDatabase(process.env.DESCRIPTIVE_HISTORY_DATABASE_URL),r=createDatabase(process.env.RESEARCH_DATABASE_URL);
 try{
  const scope=await scopeRows(d);
  assert(scope.length,'empty_scope');
  const audit=inventory(scope),containers=await registryScan(r,scope,audit);
  const local=[];
  for(const root of roots){
   const stats=await scanLocal(root,audit);
   local.push(stats);
   console.log('archive',local.length,'files',stats.files,'verified',audit.report().verified);
  }
  assert.deepEqual(await scopeRows(d),scope,'scope_changed');
  const result={format:'descriptive-replay-coverage-v1',checkedAt:new Date().toISOString(),
   scope:'accepted exposed feed maps without lookup',registryContainers:containers,local,
   limits:{maxBytes:cap,archiveDirectoryDepth:3,replayDownloads:0,queueWrites:0,patchesAssigned:0},
   ...audit.report()};
  await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  const {originals,differentBytes,...summary}=result;
  console.log(JSON.stringify(summary));
 }finally{await d.destroy();await r.destroy();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main(process.argv.slice(2));
