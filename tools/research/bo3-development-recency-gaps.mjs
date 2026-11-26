import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {prepareReleaseHistory,freezeV1ReleaseInventory} from '../../packages/db/dist/v1-release-inventory.js';

// Post-comparison participation audit; only account IDs and map times enter the gap counts.
async function pinned(path,expected){
  const bytes=await readFile(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),expected,path);return JSON.parse(bytes);
}
const reportSha256='67d7ae19b2078078876afcba390ab830ffcf5dcd5988259b1511aec039ee042b';
const report=await pinned('docs/evidence/s3-09-bo3-development-recency.json',reportSha256);
const corpus=await pinned(...report.inputs.corpus);
const groups=new Map(corpus.plans.flatMap(p=>p.groups).map(g=>[g.providerSeriesId,g]));
async function tournamentMaps(input){
  const {fingerprint,...body}=await pinned(...input);
  const metadata=body.metadata.filter(m=>Object.hasOwn(report.editions,m.leagueId));
  const ids=new Set(metadata.map(m=>m.matchId));
  const scoped=freezeV1ReleaseInventory({...body,source:{...body.source,candidates:body.source.candidates.filter(m=>ids.has(m.matchId))},metadata});
  const {history}=prepareReleaseHistory(scoped);
  return new Map(history.maps.map(m=>[m.matchId,m]));
}
const maps=await tournamentMaps(report.inputs.expanded),original=await tournamentMaps(report.inputs.original);
const byMember=new Map();
for(const m of maps.values()){
  assert(m.isPro && BigInt(m.startedAtUs)<BigInt(m.completedAtUs));
  for(const p of [...m.teamA,...m.teamB]){
    const key=p.playerId+'/'+p.accountId,prior=byMember.get(key)??[];
    prior.push({end:BigInt(m.completedAtUs),series:m.seriesKey});byMember.set(key,prior);
  }
}
const day=86400000000n,editions={},accounts=new Set(),residualAccounts=new Set();
for(const row of report.rows.filter(r=>r.expanded?.status==='ready'&&r.original?.status==='ready')){
  const g=groups.get(row.seriesId),first=g.maps.toSorted((a,b)=>a.startedAt.localeCompare(b.startedAt))[0];
  const m=maps.get(first.id);
  assert(m && m.seriesKey==='opendota:'+row.seriesId);
  const frozen=original.get(first.id);
  assert.equal(m.startedAtUs,frozen.startedAtUs);
  assert.deepEqual(m.teamA,frozen.teamA);
  assert.deepEqual(m.teamB,frozen.teamB);
  const aRadiant=BigInt(first.radiant)===(BigInt(g.teamAId)<BigInt(g.teamBId)?BigInt(g.teamAId):BigInt(g.teamBId));
  const teams=aRadiant?[m.teamA,m.teamB]:[m.teamB,m.teamA];
  const members=teams.flatMap(side=>side.toSorted((a,b)=>Number(a.playerId)-Number(b.playerId)));
  const stats=editions[row.edition]??={appearancesOver30:0,withRecentExcludedMap:0,withoutRecentExcludedMap:0};
  for(const [i,p] of members.entries()){
    if(row.expanded.ages[i]<=30)continue;
    const key=p.playerId+'/'+p.accountId,cutoff=BigInt(m.startedAtUs);
    const recent=(byMember.get(key)??[]).some(prior=>prior.series!==m.seriesKey&&prior.end<cutoff&&cutoff-prior.end<=30n*day);
    accounts.add(key);stats.appearancesOver30++;
    if(recent)stats.withRecentExcludedMap++;
    else{stats.withoutRecentExcludedMap++;residualAccounts.add(key);}
  }
}
const pooled=Object.fromEntries(Object.keys(Object.values(editions)[0]).map(k=>[k,Object.values(editions).reduce((s,v)=>s+v[k],0)]));
assert.equal(pooled.appearancesOver30,report.pooled.freshness.expanded.playersOver30);
const result={format:'bo3-development-recency-gaps-v1',reportSha256,purpose:'posthoc_participation_diagnostic',deployable:false,
  accountedEditions:Object.keys(report.editions),windowDays:30,pooled,editions,accountsOver30:accounts.size,accountsWithResidualGaps:residualAccounts.size};
await writeFile(process.argv[2],JSON.stringify(result,null,2)+'\n',{flag:'wx'});console.log(result);
