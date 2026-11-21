import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {resolveIdentity} from '../../packages/db/dist/index.js';
import {createProviderRuntime} from '../../packages/ingestion/dist/index.js';
import {captureCached,sha} from './wallachia-prior-replay-inputs.mjs';
import {loadProfile} from './wallachia-profile-history.mjs';
import {verifiedSlots} from './bo3-summer-screen.mjs';

const prefix='docs/evidence/s3-09-four-edition-';
const reportPath=prefix+'prior-import-plan.json';
const discoverySha='9254f157bacf75b75f342726a52502995168b862c505da83034329c11675cab1';

// Prefer maps with established participants, then maps covering several outstanding histories.
// A sixth candidate is a reserve for rejection by the normal map eligibility checks.
export function selectPriors(candidates,cutoffs,known,quota=6) {
  const remaining=new Map([...cutoffs.keys()].map(id=>[id,quota]));
  const assumed=new Set(known),selected=[];
  const unused=new Set(candidates);
  while([...remaining.values()].some(n=>n>0)){
    const options=[];
    for(const map of unused){
      const covered=map.players.filter(p=>remaining.get(p)>0 && map.end<cutoffs.get(p));
      if(covered.length) options.push({map,covered,unbound:map.players.filter(p=>!assumed.has(p))});
    }
    if(!options.length) break;
    options.sort((a,b)=>a.unbound.length-b.unbound.length || b.covered.length-a.covered.length ||
      b.map.end-a.map.end || a.map.id.localeCompare(b.map.id));
    const {map,covered,unbound}=options[0];
    unused.delete(map);
    selected.push(map);
    for(const p of unbound) assumed.add(p);
    for(const p of covered) remaining.set(p,remaining.get(p)-1);
  }
  return selected;
}

export async function selectedEvidence(runtime) {
  const bytes=await readFile(prefix+'prior-discovery.json.gz');
  assert.equal(sha(bytes),discoverySha);
  const discovery=JSON.parse(gunzipSync(bytes));
  const baselineBytes=await readFile(prefix+'local-history.json');
  assert.equal(sha(baselineBytes),discovery.historyReportSha256);
  const baseline=JSON.parse(baselineBytes);
  const inventoryPath='.tools/s309-wallachia-replayed-inventory-profiles-ti-s6.json';
  const inventoryBytes=await readFile(inventoryPath);
  assert.equal(sha(inventoryBytes),baseline.inputs[inventoryPath]);
  const {source}=JSON.parse(inventoryBytes);
  const existing=new Set(source.candidates.map(m=>m.matchId));
  const cutoffs=new Map(discovery.accounts.map(a=>[a.account,a.cutoff]));
  const candidates=new Map(),priors=new Map();
  for(const r of discovery.receipt.rows){
    assert(r.end_time<cutoffs.get(r.account) && r.start_time<r.end_time && !['17419','18324','18375','18920'].includes(r.leagueid));
    if(existing.has(r.match_id) || !verifiedSlots(r.slots)) continue;
    const map={id:r.match_id,end:r.end_time,players:r.slots.map(p=>p[1])};
    const memberRows=r.slots.map(([player_slot,account_id])=>({match_id:r.match_id,leagueid:r.leagueid,start_time:r.start_time,
      end_time:r.end_time,player_slot,account_id}));
    if(priors.has(map.id)) assert.deepEqual(priors.get(map.id),memberRows);
    candidates.set(map.id,map);
    priors.set(map.id,memberRows);
  }
  const profiles=[],known=new Set(),conflicts=new Set();
  const accounts=new Set([...candidates.values()].flatMap(m=>m.players));
  for(const id of accounts){
    const resolved=resolveIdentity(source.identities,id,null);
    if(resolved.status==='verified') known.add(id);
    if(resolved.status==='conflict') conflicts.add(id);
  }
  for(const p of discovery.profiles){
    const profile=await loadProfile(p.id);
    assert(!conflicts.has(p.id) && profile.review && profile.ref.captureSha256===p.captureSha256);
    profiles.push(profile);
    known.add(p.id);
  }
  const available=[...candidates.values()].filter(m=>!m.players.some(p=>conflicts.has(p)));
  let selected=selectPriors(available,cutoffs,known);
  const unavailable=new Set();
  while(true){
    const needed=[...new Set(selected.flatMap(m=>m.players).filter(p=>!known.has(p)))].sort();
    if(!needed.length) break;
    for(const p of needed){
      const profile=await loadProfile(p,runtime);
      if(profile.review){profiles.push(profile);known.add(p);}
      else unavailable.add(p);
    }
    selected=selectPriors(available.filter(m=>!m.players.some(p=>unavailable.has(p))),cutoffs,known);
  }
  const captures={};
  for(const {id} of selected){
    const obs=await captureCached(id,runtime,priors);
    captures[id]=obs.source.payloadSha256;
  }
  const report={format:'four-edition-prior-import-plan-v1',discoverySha256:discoverySha,baselineInventorySha256:sha(inventoryBytes),
    selection:'six_new_earlier_maps_per_account_if_available_no_target_outcomes',maps:selected.map(m=>m.id),
    profiles:profiles.map(p=>p.ref),unavailableProfiles:[...unavailable].sort(),captures};
  return {report,profiles,priors:new Map(selected.map(m=>[m.id,priors.get(m.id)]))};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const mode=process.argv[2];assert(['capture','verify'].includes(mode) && process.argv.length===3);
  const runtime=mode==='capture'?createProviderRuntime(process.env,120):null;
  try{
    const {report}=await selectedEvidence(runtime);
    if(mode==='capture') await writeFile(reportPath,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    else assert.deepEqual(report,JSON.parse(await readFile(reportPath)));
    console.log('Selected earlier maps',report.maps.length,'numeric profiles',report.profiles.length);
  }finally{await runtime?.close();}
}
