import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pinned,sha} from './research-inputs.mjs';

const [root,mode]=process.argv.slice(2);
assert(root && ['plan','capture','verify'].includes(mode));
const capture=join(root,'capture'), source=join(capture,'.tools');
const manifest=await pinned(join(capture,'manifest.json'),'55465b35ee0ef01fd694a1d928f95ce8717b0abe6007e9276a2e0587e38c8060');
const load=name=>pinned(join(source,name),manifest.files['.tools/'+name].sha256);
const transition=(await load('pc2-bo3-patch-windows-20261205.json')).transitions.find(t=>t.patch==='7.38');
const cut=Date.parse(transition.utc)/1000, archive=await load('pc2-bo3-738-membership.json');
assert.equal(sha(archive.body),archive.sha256);
const membership=JSON.parse(archive.body).rows;
const targets=(await load('pc2-bo3-738-coverage-final-20261205.json')).rows.filter(r=>
  r.ledgerMatch && r.eloPc1==='earlier_history_gap' && r.eloPc2==='earlier_history_gap');
const series=targets.map(t=>{
  const entry=membership.find(r=>r.series===t.series);
  assert(entry.closed && entry.typ===1 && entry.league===t.league);
  assert.deepEqual(entry.maps,t.maps);
  assert.equal(Number(entry.starts[0])*1000,Date.parse(t.firstUtc));
  assert(Number(entry.starts[0])>=cut-14*86400 && Number(entry.starts[0])<cut);
  return {period:'before',id:t.series,league:t.league,maps:entry.maps.map((id,i)=>({
    id,start:Number(entry.starts[i]),duration:entry.durations[i]}))};
});
assert.equal(series.length,11);
const inventory=await load('research-history-pc2-20261123-inventory.json');
const development=await pinned('.tools/s309-development-r1.json','3f2e106de2798fa93bcbff47f6dca6597b4d9063f1c6d6cbdc9381b00aebe35c');
const panel=(await load('pc2-bo3-patch-panel-2025.json')).rows;
for(const row of panel.filter(r=>Number(r.cutoff)/1e6>=cut && Number(r.cutoff)/1e6<cut+14*86400)){
  assert.equal(row.league,'17765');
  const aliases=inventory.source.aliases.filter(a=>a.provider==='opendota' && a.providerSeriesId===row.id);
  assert.equal(aliases.length,1);
  const maps=inventory.source.candidates.filter(c=>c.seriesId===aliases[0].seriesId)
    .sort((a,b)=>a.startedAtUs.localeCompare(b.startedAtUs)).map(c=>{
      assert(c.isPro && inventory.metadata.find(m=>m.matchId===c.matchId)?.leagueId===row.league);
      return {id:c.matchId,start:Number(c.startedAtUs)/1e6,duration:Number(BigInt(c.endedAtUs)-BigInt(c.startedAtUs))/1e6};
    });
  assert.equal(maps[0].start,Number(row.cutoff)/1e6);
  const key='opendota:'+row.id;
  const target=development.result.rows.find(s=>s.seriesKey===key);
  const label=development.result.labels.find(s=>s.seriesKey===key);
  assert.equal(target.bestOf,3);
  assert.deepEqual(maps.map(m=>m.id),target.input.mapIds);
  assert.deepEqual([...label.source.mapIds].sort(),maps.map(m=>m.id).sort());
  series.push({period:'after',id:row.id,league:row.league,maps});
}
assert.equal(series.length,39);
assert.equal(new Set(series.map(s=>s.id)).size,39);
const maps=series.flatMap(s=>s.maps.map(m=>({...m,series:s.id,league:s.league})));
assert.equal(new Set(maps.map(m=>m.id)).size,maps.length);
assert(series.every(s=>[2,3].includes(s.maps.length)));
const pilot=await pinned('.tools/h3-stratz-pilot-patch-receipts-r1.json','af031bdf42a3a8ed1f41d82b57e1ebbc975e07cd2604162aac0c818b352a445b');
assert.equal(sha(pilot.catalog.body),'9dfba7c206d928f2768d2b24e30d2a554cd6aebb46bedbc1347fae67c7ed5f41');
const catalogue=JSON.parse(pilot.catalog.body).data.constants.gameVersions;
const names=new Map(catalogue.map(v=>[v.id,v.name]));
assert.equal(names.size,catalogue.length);
const byId=new Map(),evidence=[];
function accept(m,v,digest){
  assert(v && String(v.id)===m.id && String(v.seriesId)===m.series && String(v.leagueId)===m.league);
  assert.equal(v.startDateTime,m.start);assert.equal(v.durationSeconds,m.duration);
  assert(Number.isInteger(v.gameVersionId)&&names.has(v.gameVersionId));
  byId.set(m.id,{versionId:v.gameVersionId,version:names.get(v.gameVersionId),sourceSha256:digest});
}
for(const m of maps){
  const existing=pilot.receipts.find(r=>r.id===m.id);
  if(existing){
    assert.equal(sha(existing.body),existing.bodySha256);
    accept(m,JSON.parse(existing.body).data.match,existing.bodySha256);
  }
}
const folder=join(root,'version-receipts'), pending=maps.filter(m=>!byId.has(m.id));
console.log({series:series.length,maps:maps.length,pilotHits:byId.size});
if(mode==='plan') process.exit(0);
if(mode==='capture') await mkdir(folder,{recursive:true});
for(let i=0;i<pending.length;i+=4){
  const batch=pending.slice(i,i+4);
  assert(batch.every(m=>/^[1-9]\d+$/.test(m.id)));
  const query='query Bo3Versions { '+batch.map(m=>'m'+m.id+': match(id:'+m.id+') { id seriesId leagueId startDateTime durationSeconds gameVersionId }').join(' ')+' }';
  const file=join(folder,sha(query)+'.json');
  let receipt;
  try {receipt=JSON.parse(await readFile(file));}
  catch(error){
    if(error.code!=='ENOENT'||mode!=='capture')throw error;
    const token=process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
    assert(token && !/[\r\n]/.test(token));
    await delay(1200);
    const res=await fetch('https://api.stratz.com/graphql',{method:'POST',redirect:'error',signal:AbortSignal.timeout(25000),
      headers:{'User-Agent':'STRATZ_API',Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({query})});
    assert(res.ok,'STRATZ HTTP '+res.status+' retry-after '+res.headers.get('retry-after'));
    const body=await res.text();
    assert(!JSON.parse(body).errors,'STRATZ GraphQL error');
    receipt={query,fetchedAt:new Date().toISOString(),body,sha256:sha(body)};
    await writeFile(file,JSON.stringify(receipt)+'\n',{flag:'wx'});
  }
  assert.equal(receipt.query,query);assert.equal(sha(receipt.body),receipt.sha256);
  const response=JSON.parse(receipt.body);assert(!response.errors);
  for(const m of batch)accept(m,response.data['m'+m.id],receipt.sha256);
  evidence.push({file:sha(query)+'.json',sha256:receipt.sha256,fetchedAt:receipt.fetchedAt});
}
const rows=series.map(s=>({...s,maps:s.maps.map(m=>({...m,...byId.get(m.id)}))}));
const summary=Object.fromEntries(['before','after'].map(period=>{
  const selected=rows.filter(s=>s.period===period);
  const versions=Map.groupBy(selected.flatMap(s=>s.maps),m=>m.version);
  return [period,{series:selected.length,maps:selected.flatMap(s=>s.maps).length,
    counts:Object.fromEntries([...versions].map(([key,v])=>[key,v.length])),
    mixedSeries:selected.filter(s=>new Set(s.maps.map(m=>m.versionId)).size>1).map(s=>s.id)}];
}));
const bytes=JSON.stringify({format:'bo3-738-stratz-map-versions-v1',publicationUtc:transition.utc,catalogSha256:pilot.catalog.sha256,
  evidence,summary,rows},null,2)+'\n';
const out=join(root,'bo3-738-map-versions.json');
if(mode==='verify'){
  assert.equal(sha(bytes),'93644ba4c579cd53ec5b530e280b982b207f692f6d0e084132cd131aae68b62b');
  assert.equal(await readFile(out,'utf8'),bytes);
}
else await writeFile(out,bytes,{flag:'wx'});
console.log(summary,sha(bytes));
