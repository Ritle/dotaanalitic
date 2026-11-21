// Bounded discovery from roster metadata; only numeric profile evidence is exported.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile,writeFile } from 'node:fs/promises';
import { gzipSync,gunzipSync } from 'node:zlib';
import { createProviderRuntime } from '../../packages/ingestion/dist/index.js';
import { loadProfile } from './wallachia-profile-history.mjs';
import { verifiedSlots } from './bo3-summer-screen.mjs';

const prefix='docs/evidence/s3-09-four-edition-';
const mode=process.argv[2];
assert(['capture','verify'].includes(mode) && process.argv.length===3);
const sha=b=>createHash('sha256').update(b).digest('hex');
const studyBytes=await readFile(prefix+'local-history.json');
const {isolated,inputs}=JSON.parse(studyBytes);
const lineupBytes=await readFile(prefix+'first-lineups.json');
assert.equal(sha(lineupBytes),inputs[prefix+'first-lineups.json']);
const firstMaps=new Map(JSON.parse(lineupBytes).rows.map(r=>[r.match_id,r.slots]));
const unresolved=[...new Set(isolated.rows.flatMap(r=>r.unboundAccounts??[]))].sort();
const accounts=[...new Set([...unresolved,...isolated.rows.flatMap(r=>(r.shortHistory??[]).map(p=>p.accountId))])].sort();
const cutoff=new Map();
for(const r of isolated.rows) for(const [,id] of firstMaps.get(r.first))
  if(accounts.includes(id)) cutoff.set(id,Math.min(cutoff.get(id)??Infinity,r.start));
assert(accounts.length>0 && accounts.length<=20);
for(const a of accounts) assert(/^\d+$/.test(a) && Number.isSafeInteger(cutoff.get(a)));
const values=accounts.map(a=>'('+a+'::bigint,'+cutoff.get(a)+')').join(',');
const query=`WITH candidate AS (SELECT a.account,m.* FROM (VALUES ${values}) a(account,cutoff)
 CROSS JOIN LATERAL (SELECT g.match_id,g.leagueid,g.start_time,g.start_time+g.duration AS end_time
 FROM player_matches p JOIN matches g ON p.match_id=g.match_id JOIN leagues l ON l.leagueid=g.leagueid
 WHERE p.account_id=a.account AND g.start_time>=1704067200 AND g.duration>0 AND g.start_time+g.duration<a.cutoff
 AND g.leagueid NOT IN (18324,18920,17419,18375) AND l.tier IN ('professional','premium') AND g.series_id>0
 AND g.radiant_team_id>0 AND g.dire_team_id>0 AND g.radiant_team_id<>g.dire_team_id
 ORDER BY g.start_time DESC,g.match_id DESC LIMIT 25) m)
 SELECT c.account::text,c.match_id::text,c.leagueid::text,c.start_time,c.end_time,
 json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot) AS slots
 FROM candidate c JOIN player_matches p ON p.match_id=c.match_id
 GROUP BY c.account,c.match_id,c.leagueid,c.start_time,c.end_time ORDER BY c.account,c.match_id LIMIT 501`;
const file=prefix+'prior-discovery.json.gz';
let receipt;
if(mode==='capture'){
  const url=new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql',query);
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000)});
  assert.equal(res.status,200);
  const bytes=Buffer.from(await res.arrayBuffer()), body=JSON.parse(bytes);
  assert.equal(body.err,null);assert(body.rows.length<=25*accounts.length);
  receipt={query,payloadSha256:sha(bytes),fetchedAt:new Date().toISOString(),rows:body.rows};
} else receipt=JSON.parse(gunzipSync(await readFile(file))).receipt;
assert.equal(receipt.query,query);
const byAccount=new Map(accounts.map(a=>[a,new Set()]));
for(const r of receipt.rows) {
  assert(accounts.includes(r.account) && /^[1-9]\d*$/.test(r.match_id) && !['18324','18920','17419','18375'].includes(r.leagueid));
  assert(Number.isSafeInteger(r.start_time) && r.start_time>=1704067200 && r.end_time>r.start_time && r.end_time<cutoff.get(r.account));
  if(verifiedSlots(r.slots) && r.slots.some(p=>p[1]===r.account)) byAccount.get(r.account).add(r.match_id);
}
const profiles=[];
const runtime=mode==='capture'?createProviderRuntime(process.env,unresolved.length+2):null;
try {
  for(const id of unresolved){
    const {ref,review,reason}=await loadProfile(id,runtime);
    profiles.push({...ref,numericBindingReady:!!review,reason});
  }
} finally {await runtime?.close();}
const result={format:'four-edition-prior-metadata-v1',historyReportSha256:sha(studyBytes),receipt,profiles,
  accounts:accounts.map(account=>({account,cutoff:cutoff.get(account),earlierCompleteMaps:byAccount.get(account).size})),
  uniqueCompleteMaps:new Set([...byAccount.values()].flatMap(s=>[...s])).size,imported:0};
if(mode==='capture') await writeFile(file,gzipSync(JSON.stringify(result)),{flag:'wx'});
else assert.deepEqual(result,JSON.parse(gunzipSync(await readFile(file))));
console.log('Accounts:',accounts.length,'with at least five maps:',result.accounts.filter(a=>a.earlierCompleteMaps>=5).length,'unique maps:',result.uniqueCompleteMaps,'numeric profiles:',profiles.filter(p=>p.numericBindingReady).length);
