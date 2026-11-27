import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {baselineSha,captureWindows,loadTargets,windowSeconds} from './bo3-fresh-history-scope.mjs';
import {readExplorer} from './bo3-fresh-history-source.mjs';
import {sha,pinned} from './bo3-premier-details.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132];
const positive=v=>typeof v==='string' && /^[1-9]\d*$/.test(v);
const account=v=>positive(v) && BigInt(v)<4294967295n;
const sortIds=ids=>[...ids].sort((a,b)=>Number(BigInt(a)-BigInt(b)));
const validSides=r=>positive(r.radiant) && positive(r.dire) && r.radiant!==r.dire;

function reconcile(id,rows) {
  const complete=[],knownSlots=new Map(),teams=new Map();
  let conflict=false;
  for(const r of rows) {
    assert(id===r.id && positive(id) && positive(r.league) && ['professional','premium'].includes(r.tier));
    assert(Number.isSafeInteger(r.start_time) && Number.isSafeInteger(r.duration) && r.duration>0);
    assert(Number.isFinite(Date.parse(r.fetchedAt)) && Date.parse(r.fetchedAt)>=(r.start_time+r.duration)*1000);
    if(r.confirmedAt!==null) assert(Date.parse(r.confirmedAt)>=Date.parse(r.fetchedAt));
    for(const side of ['radiant','dire']) if(positive(r[side])) {
      if(teams.has(side) && teams.get(side)!==r[side]) conflict=true;
      teams.set(side,r[side]);
    }
    const members=r.players.toSorted((a,b)=>a[0]-b[0]);
    for(const [slot,player] of members) if(account(player)) {
      if(knownSlots.has(slot) && knownSlots.get(slot)!==player) conflict=true;
      knownSlots.set(slot,player);
    }
    if(members.length===10 && members.every(([slot,p],i)=>slot===slots[i] && account(p)) &&
       new Set(members.map(p=>p[1])).size===10 && validSides(r)) complete.push({...r,members});
  }
  if(conflict || new Set(rows.map(r=>JSON.stringify([r.league,r.start_time,r.duration]))).size!==1)
    return {id,reason:'SOURCE_CONFLICT'};
  if(!complete.length) return {id,reason:'INCOMPLETE_MAP'};
  const r=complete[0];
  const known=complete.filter(v=>v.confirmedAt!==null).sort((a,b)=>Date.parse(a.confirmedAt)-Date.parse(b.confirmedAt))[0];
  return {id,league:r.league,end:r.start_time+r.duration,accounts:r.members.map(p=>p[1]),confirmedAt:known?.confirmedAt??null,
    receiptId:known?.receiptId??null,sources:[...new Set(complete.map(v=>v.provider))].sort()};
}

export function inventory(targets,records) {
  const editions=new Set(targets.map(t=>t.edition));
  assert(records.every(r=>!editions.has(r.league)),'target edition in source');
  const excludedMapIds=new Set();
  for(const ids of new Set(targets.map(t=>t.excludedMapIds))) {
    for(const id of ids) excludedMapIds.add(id);
  }
  assert(records.every(r=>!excludedMapIds.has(r.id)),'target map ID in source');
  const maps=Object.entries(Object.groupBy(records,r=>r.id)).map(([id,group])=>reconcile(id,group));
  const usable=maps.filter(m=>!m.reason);
  const rows=targets.map(t=>{
    const since=t.cutoff-windowSeconds;
    const matched=usable.filter(m=>m.end>=since && m.end<t.cutoff && m.accounts.some(p=>t.accounts.includes(p)));
    const additions=matched.filter(m=>!t.baseline.has(m.id));
    const timely=additions.filter(m=>m.confirmedAt!==null && Date.parse(m.confirmedAt)<t.cutoff*1000);
    const latest=t.accounts.map((p,i)=>additions.reduce((v,m)=>m.accounts.includes(p)?Math.max(v,m.end):v,t.lastBaselineEnd[i]));
    return {edition:t.edition,seriesId:t.seriesId,cutoffAt:new Date(t.cutoff*1000).toISOString(),historySha256:t.historySha256,
      accounts:t.accounts,lastBaselineEnd:t.lastBaselineEnd,lastWithAdditionsEnd:latest,
      freshPlayersBefore:t.lastBaselineEnd.filter(v=>v>=since).length,freshPlayersAfter:latest.filter(v=>v>=since).length,
      alreadyUsed:matched.length-additions.length,additionalIds:sortIds(additions.map(m=>m.id)),timelyIds:sortIds(timely.map(m=>m.id))};
  });
  function summary(group) {
    return {series:group.length,withAdditions:group.filter(r=>r.additionalIds.length).length,
      withTimelyAdditions:group.filter(r=>r.timelyIds.length).length,
      distinctMaps:new Set(group.flatMap(r=>r.additionalIds)).size,
      distinctTimely:new Set(group.flatMap(r=>r.timelyIds)).size,mapSeriesPairs:group.reduce((s,r)=>s+r.additionalIds.length,0),
      allTenFreshBefore:group.filter(r=>r.freshPlayersBefore===10).length,allTenFreshAfter:group.filter(r=>r.freshPlayersAfter===10).length,
      playerAppearances:group.length*10,freshBefore:group.reduce((s,r)=>s+r.freshPlayersBefore,0),freshAfter:group.reduce((s,r)=>s+r.freshPlayersAfter,0)};
  }
  const added=new Set(rows.flatMap(r=>r.additionalIds));
  return {uniqueSourceMaps:maps.length,held:maps.filter(m=>m.reason),summary:summary(rows),
    byEdition:Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.edition)).map(([k,v])=>[k,summary(v)])),
    maps:usable.filter(m=>added.has(m.id)).sort((a,b)=>a.end-b.end || Number(BigInt(a.id)-BigInt(b.id))),rows};
}

const sharedPaths=[
  ['pc1','.tools/research-history-pc1-20261123-inventory.json','315213a26fb0e41955c169019d7712113e6f9e4fa0f971943677d796673d6d0a'],
  ['pc2','.tools/research-history-pc2-20261123-restore/files/.tools/research-history-pc2-20261123-inventory.json','c14c493b62c919cb3b4edac56f255892c36319413fe2ae28ac82830cf6b7b5bb']
];
async function sharedIndex(targets) {
  const indexes=[];
  for(const [pc,path,sha256] of sharedPaths) {
    const archive=await pinned(path,sha256),editions=new Set(targets.map(t=>t.edition));
    const leagues=new Map(archive.metadata.map(m=>[m.matchId,m.leagueId]));
    const matches=archive.source.candidates.flatMap(m=>{
      const league=leagues.get(m.matchId);assert(league);
      if(editions.has(league) || !m.endedAtUs) return [];
      const end=Number(m.endedAtUs)/1e6,accounts=m.players.map(p=>p.sourceAccountId).filter(account);
      if(!targets.some(t=>end>=t.cutoff-windowSeconds && end<t.cutoff && accounts.some(p=>t.accounts.includes(p)))) return [];
      return [{id:m.matchId,league,end,accounts}];
    });
    indexes.push({pc,sha256,candidates:archive.source.candidates.length,matches});
  }
  return indexes;
}
function compareShared(targets,indexes,report) {
  return indexes.map(({pc,sha256,candidates,matches})=>{
    const additional=new Set(),unassessed=new Set();
    for(const [i,t] of targets.entries()) {
      const discovered=new Set(report.rows[i].additionalIds);
      for(const m of matches) if(m.end>=t.cutoff-windowSeconds && m.end<t.cutoff && m.accounts.some(a=>t.accounts.includes(a)) && !t.baseline.has(m.id)) {
        additional.add(m.id);
        if(!discovered.has(m.id)) unassessed.add(m.id);
      }
    }
    return {pc,sha256,candidates,matched:matches.length,additionalIds:sortIds(additional),unassessedIds:sortIds(unassessed)};
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,input,arg,out]=process.argv.slice(2);
  assert(out && ['pack','review'].includes(mode),'pack DIR LOCAL_JSON OUT or review BUNDLE SHA OUT');
  const targets=await loadTargets(),windows=captureWindows(targets);
  if(mode==='pack') {
    const pages=await readExplorer(targets,input);
    const explorer={};
    for(const p of pages) explorer[p.querySha256]=JSON.parse(await readFile(join(input,p.querySha256+'.json')));
    const local=JSON.parse(await readFile(arg));
    assert.deepEqual(local.windows,windows);
    const shared=await sharedIndex(targets);
    const bytes=JSON.stringify({format:'bo3-fresh-history-sources-v1',baselineSha,local,explorer,shared})+'\n';
    await writeFile(out,bytes,{flag:'wx'});console.log(sha(bytes));
  } else {
    const bytes=await readFile(input);assert.equal(sha(bytes),arg);
    const {format,baselineSha:base,local,explorer,shared}=JSON.parse(bytes);
    assert.equal(format,'bo3-fresh-history-sources-v1');assert.equal(base,baselineSha);
    assert.equal(local.format,'bo3-fresh-local-receipts-v1');assert.deepEqual(local.windows,windows);
    const pages=await readExplorer(targets,explorer);
    const records=pages.flatMap(p=>p.rows.map(r=>({...r,provider:'opendota_explorer',fetchedAt:p.fetchedAt,confirmedAt:null})));
    for(const r of local.rows) records.push({...r,provider:'local_opendota_receipt',fetchedAt:r.fetched_at,
      confirmedAt:r.confirmed_at,receiptId:r.receipt_id});
    const report={format:'bo3-fresh-history-inventory-v1',purpose:'development_only',baselineSha,sourceBundleSha256:arg,
      windowDays:windowSeconds/86400,localClocks:local.clocks,pages:pages.map(({rows,...p})=>({...p,n:rows.length})),
      ...inventory(targets,records)};
    report.sharedArchives=compareShared(targets,shared,report);
    const output=JSON.stringify(report)+'\n';
    await writeFile(out,output,{flag:'wx'});console.log(JSON.stringify({sha256:sha(output),summary:report.summary,editions:report.byEdition,held:report.held.length}));
  }
}
