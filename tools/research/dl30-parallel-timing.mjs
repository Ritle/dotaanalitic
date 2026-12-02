import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {link,mkdir,readFile,readdir,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createProviderRuntime,retryAfterMilliseconds,leagueRosterOriginal} from '../../packages/ingestion/dist/index.js';
import {sql} from '../../packages/db/dist/index.js';
import {readQualifierStratz} from '../../apps/worker/dist/qualifier-sources.js';
import {projectGraph} from './bo3-live-timing-core.mjs';
import {discoverMaps,dueSources,projectDetail,sha,summarize,timingState} from './dl30-parallel-timing-core.mjs';

const planBytes=await readFile(new URL('./dl30-parallel-timing-plan.json',import.meta.url));
const plan=JSON.parse(planBytes),planSha=sha(planBytes);
const [mode,directory,output,...extra]=process.argv.slice(2);
const reportMode=['report','report-final'].includes(mode);
assert(directory&&!extra.length&&(['poll','probe'].includes(mode)&&!output||reportMode&&output),
  'Usage: dl30-parallel-timing.mjs poll|probe JOURNAL or report|report-final JOURNAL OUTPUT');
const step=plan.intervalMinutes*60_000,start=Date.parse(plan.windowStart),end=Date.parse(plan.windowEnd);
const graphUrl=leagueRosterOriginal(plan.leagueId);
const iso=()=>new Date().toISOString();
await mkdir(directory,{recursive:true});

async function writeAtomic(path,bytes,allowIdentical=false) {
  const temp=path+'.'+randomUUID()+'.tmp';
  await writeFile(temp,bytes,{flag:'wx',flush:true,mode:0o600});
  try{
    await link(temp,path);
    return 'saved';
  }catch(error){
    if(error.code!=='EEXIST'||!allowIdentical)throw error;
    assert.equal(await readFile(path,'utf8')===bytes,true,'final report differs from the saved file');
    return 'already_saved';
  }finally{await unlink(temp);}
}

function save(name,value) {
  return writeAtomic(join(directory,name),JSON.stringify({planSha,...value})+'\n');
}

function graphMaps(bytes,graph) {
  const nodes=projectGraph(bytes,{url:graphUrl,fetchedAt:graph.fetchedAt,status:200,sha256:graph.bodySha256,file:'valve-graph'});
  assert.equal(String(JSON.parse(bytes).info.league_id),plan.leagueId);
  return discoverMaps(nodes,plan);
}

async function journal(verify=false) {
  const names=(await readdir(directory)).filter(n=>/^(slot|graph|probe)-\d+\.json$|^detail-\d+-\d+-(openDota|stratz)\.json$/.test(n)).sort();
  const records=await Promise.all(names.map(async name=>{
    const row=JSON.parse(await readFile(join(directory,name)));
    assert.equal(row.planSha,planSha);
    return {name,row};
  }));
  const graphs=records.filter(r=>r.name.startsWith('graph-')).map(r=>r.row);
  if(verify)for(const graph of graphs.filter(g=>g.bodySha256)){
    assert.match(graph.bodySha256,/^[a-f0-9]{64}$/);
    const bytes=await readFile(join(directory,graph.bodySha256+'.body'));
    assert.equal(sha(bytes),graph.bodySha256);
    assert.deepEqual(graphMaps(bytes,graph),graph.maps);
  }
  return {graphs,details:records.filter(r=>r.name.startsWith('detail-')).map(r=>r.row),
    slots:records.filter(r=>r.name.startsWith('slot-')).map(r=>r.row.slot)};
}

async function readGraph(slot) {
  const graph={slot,sentAt:iso(),fetchedAt:null,httpStatus:null,retryAt:null,bodySha256:null,maps:[]};
  try{
    const response=await fetch(graphUrl,{redirect:'error',signal:AbortSignal.timeout(15000)});
    graph.httpStatus=response.status;
    const wait=retryAfterMilliseconds(response.headers.get('retry-after'),Date.now());
    if(wait!==null||response.status===429)graph.retryAt=new Date(Date.now()+(wait??step)).toISOString();
    if(response.ok){
      const chunks=[];
      let size=0;
      for await(const chunk of response.body??[]){
        size+=chunk.length;
        assert(size<=4*1024*1024,'oversized Valve graph');
        chunks.push(chunk);
      }
      const bytes=Buffer.concat(chunks,size);
      graph.fetchedAt=iso();
      const bodySha256=sha(bytes);
      graph.maps=graphMaps(bytes,{...graph,bodySha256});
      const file=join(directory,bodySha256+'.body');
      await writeFile(file,bytes,{flag:'wx',flush:true,mode:0o600}).catch(async error=>{
        if(error.code!=='EEXIST')throw error;
        assert.equal(sha(await readFile(file)),bodySha256);
      });
      graph.bodySha256=bodySha256;
    }else await response.body?.cancel();
  }catch{graph.error='graph_unavailable';}
  graph.fetchedAt??=iso();
  return graph;
}

async function poll() {
  const now=Date.now();
  let slot;
  if(mode==='poll'){
    if(now<start||now>=end)return {status:now<start?'not_started':'window_closed'};
    slot=Math.floor((now-start)/step);
    if(now+120000>=start+(slot+1)*step)return {status:'slot_near_end',slot};
    try{await save('slot-'+slot+'.json',{slot,reservedAt:iso()});}
    catch(error){if(error.code==='EEXIST')return {status:'slot_already_reserved',slot};throw error;}
  }
  const database=new URL(process.env.DATABASE_URL??'');
  assert(['localhost','127.0.0.1'].includes(database.hostname),'Expected local provider quota tables');
  const token=process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
  assert(token,'STRATZ_API_TOKEN required');
  const runtime=createProviderRuntime(process.env,1);
  try{
    if(mode==='probe'){
      await sql`SELECT to_regclass('provider_quotas') AS opendota,to_regclass('role_profile_stratz_quota') AS stratz`.execute(runtime.db).then(result=>{
        assert(Object.values(result.rows[0]).every(Boolean),'Expected quota tables');
      });
      const probe=await readGraph(null);
      assert(probe.bodySha256,'Valve graph preflight failed');
      await save('probe-'+now+'.json',probe);
      return {status:'ready',httpStatus:probe.httpStatus,league:plan.leagueId,eligibleMaps:probe.maps.length};
    }
    const before=await journal();
    if(before.graphs.some(g=>g.retryAt&&Date.parse(g.retryAt)>now))return {status:'valve_cooldown',slot};
    const graph=await readGraph(slot);
    await save('graph-'+slot+'.json',graph);
    if(!graph.bodySha256)return {status:'graph_unavailable',slot};
    const rows=timingState([...before.graphs,graph],before.details);
    assert(rows.length<=plan.maxMaps,'Round exceeds registered map budget');
    const due=rows.map(row=>({row,list:dueSources(row,plan,Date.now())})).filter(job=>job.list.length);
    const cooldown=new Map();
    for(const attempt of before.details.filter(r=>r.retryAt)){
      cooldown.set(attempt.source,Math.max(cooldown.get(attempt.source)??0,Date.parse(attempt.retryAt)));
    }
    let attempts=0;
    let mapsRequested=0;
    for(const {row,list} of due){
      if(mapsRequested>=plan.maxMapsPerSlot||Date.now()+22000>=start+(slot+1)*step)break;
      const available=list.filter(source=>(cooldown.get(source)??0)<=Date.now());
      if(!available.length)continue;
      mapsRequested++;
      await Promise.all(available.map(async source=>{
        const target=row.target,sentAt=iso();
        let outcome;
        try{
          let map,bodySha256,fetchedAt;
          if(source==='openDota'){
            const result=await runtime.clientForJob().getMatch(target.mapId);
            ({data:map,source:{payloadSha256:bodySha256,fetchedAt}}=result);
          }else{
            const result=await readQualifierStratz(runtime.db,token,target.mapId);
            ({map,sha:bodySha256,fetchedAt}=result);
          }
          outcome={fetchedAt,bodySha256,detail:projectDetail(source,map,target,plan.leagueId,fetchedAt)};
        }catch(error){
          const code=error?.code??error?.reason;
          const retry=Number(error?.retryAfterMs);
          outcome={fetchedAt:iso(),error:typeof code==='string'&&/^[a-z_]+$/.test(code)?code:'transport_or_response_error',
            retryAt:Number.isFinite(retry)&&retry>0?new Date(Date.now()+retry).toISOString():null};
          if(outcome.retryAt)cooldown.set(source,Date.parse(outcome.retryAt));
        }
        await save('detail-'+slot+'-'+target.mapId+'-'+source+'.json',{slot,mapId:target.mapId,source,sentAt,...outcome});
        attempts++;
      }));
      await delay(1450);
    }
    return {status:'observed',slot,discovered:rows.length,attempts};
  }finally{await runtime.close();}
}

async function report(){
  const now=Date.now();
  if(mode==='report-final'&&now<end)return {status:'not_due'};
  const history=await journal(true);
  const elapsed=Math.max(0,Math.floor((Math.min(now,end)-start)/step));
  const elapsedSet=new Set(history.slots.filter(s=>s<elapsed));
  const result={format:'dl30-parallel-timing-report-v1',planSha,state:now<start?'not_started':now<end?'collecting':'window_closed',elapsedSlots:elapsed,
    missedSlots:elapsed-elapsedSet.size,graphSuccess:history.graphs.filter(g=>g.bodySha256).length,
    ...summarize(timingState(history.graphs,history.details))};
  const status=await writeAtomic(output,JSON.stringify(result,null,2)+'\n',mode==='report-final');
  return {status,state:result.state,maps:result.maps,complete:result.complete,
    comparison:result.comparison,elapsedSlots:elapsed,missedSlots:result.missedSlots};
}

console.log(JSON.stringify(await (reportMode?report():poll())));
