import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {pinned, sha} from './bo3-premier-details.mjs';
import {resolveRoster} from './bo3-fresh-paired-replay.mjs';
import {checkMap} from './bo5-dl28-coverage.mjs';
import {verifyPage, sourceQuery} from './bo3-fresh-paired-source.mjs';

const inputs = {
  bo3:['.tools/s3-09-bo3-recent-form.json','5cd5f0218aad7d96fa1b683ed2146a579a82731a3b83b862d8b0345e16dc5b92'],
  bo5:['.tools/bo5-form-first.json','260e0567f180c5710804114be347000e4bb44b31cb98dfbe266af4a5d09fae76'],
  native:['.tools/bo5-path-sources.json','bc7b8e3b3b0f78514f96297b4190258eece00baa8a745b891bba80ed3e9445ac'],
  wallachia:['docs/evidence/s3-09-wallachia-series-registers.json.gz','9a438091827ef04003face2cc5d4fa0119998b410bf10ea6dc6ec8ae8515c0d0'],
  qualifier:['.tools/bo5-dl28q-report.json','1c94002821f45d25fcdfb2f7c7fd93493a06edeedc6a500b5d0a928a478956f8'],
  qualifierValve:['.tools/h2-membership-valve-20261123/19089.json','827972ce4afee11e8c2c32fe7d6148c75a9cabdf8945c81363e12190f2bf6b4f']
};
const micros = iso => String(BigInt(Date.parse(iso))*1000n);
function same(a,b) {
  const sortedB=b.toSorted();
  return a.length===b.length && a.toSorted().every((v,i)=>v===sortedB[i]);
}
function five(accounts) {
  assert(accounts.length===5 && new Set(accounts).size===5);
  assert(accounts.every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id) && BigInt(id)<4294967295n));
  return accounts.toSorted().join('/');
}

// Credit a side only when exactly the same accounts played every map for that side.
export function completeSeries(native,bestOf,maps) {
  if (![1,3,5].includes(bestOf) || !same(native.maps,maps.map(m=>m.id))) return null;
  assert.equal(new Set(native.maps).size,native.maps.length);
  const ordered=maps.toSorted((a,b)=>Number(BigInt(a.start)-BigInt(b.start)));
  const need=(bestOf+1)/2, wins=[0,0], keys=[undefined,undefined];
  if (!ordered.length || BigInt(ordered[0].start)!==BigInt(native.start)*1000000n) return null;
  let end=0n;
  for (const m of ordered) {
    if (!same(native.teams,[m.radiant,m.dire]) || m.radiant===m.dire ||
        BigInt(m.start)<end || BigInt(m.end)<=BigInt(m.start) || wins.includes(need)) return null;
    assert.equal(typeof m.radiantWon,'boolean');
    assert.equal(new Set([...m.teamA,...m.teamB]).size,10);
    const rad=native.teams.indexOf(m.radiant);
    for (const [side,accounts] of [[rad,m.teamA],[1-rad,m.teamB]]) {
      const key=five(accounts);
      if (keys[side]===undefined) keys[side]=key;
      else if (keys[side]!==key) keys[side]=null;
    }
    wins[m.radiantWon?rad:1-rad]++;
    end=BigInt(m.end);
  }
  if (!wins.includes(need)) return null;
  return {id:native.id,league:native.league,bestOf,teams:native.teams,keys,wins,
    winner:native.teams[wins.indexOf(need)],end:String(end),maps:ordered.map(m=>m.id)};
}

export function priorFor(target,history,allowed) {
  const sides=[[],[]];
  for (const h of history) {
    if (h.id===target.id || BigInt(h.end)>=BigInt(target.cutoff) || !allowed(h)) continue;
    for (const [side,key] of target.keys.entries()) {
      if (h.keys.includes(key)) sides[side].push(h.id);
    }
  }
  return sides;
}

function summarize(rows,byId) {
  return Object.fromEntries(['frozen','rolling'].map(policy=>{
    const depths=rows.map(r=>r[policy].map(ids=>ids.length));
    const stable=rows.map(r=>r[policy].map(ids=>ids.filter(id=>byId.get(id).keys.every(Boolean)).length));
    const multiMap=rows.map(r=>r[policy].map(ids=>ids.filter(id=>byId.get(id).bestOf>1).length));
    const both=(pairs,n)=>pairs.filter(([a,b])=>Math.min(a,b)>=n).length;
    const median=xs=>{
      const a=xs.toSorted((x,y)=>x-y);
      return a.length?(a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2:null;
    };
    return [policy,{targets:rows.length,sidesWithHistory:depths.flat().filter(n=>n>0).length,
      bothAtLeast:Object.fromEntries([1,3,5].map(n=>[n,both(depths,n)])),
      bothAtLeastWithStableOpponents:Object.fromEntries([1,3,5].map(n=>[n,both(stable,n)])),
      bothAtLeastUsingOnlyBO3BO5:Object.fromEntries([1,3,5].map(n=>[n,both(multiMap,n)])),
      medianSideDepth:median(depths.flat()),medianPairedDepth:median(depths.map(p=>Math.min(...p)))}];
  }));
}

async function historyAudit() {
  const [bo3,bo5,native,qual,qualValve]=await Promise.all(['bo3','bo5','native','qualifier','qualifierValve'].map(k=>pinned(...inputs[k])));
  const [inventory,corpus,gate,outcomes]=await Promise.all([qual.pins.inventory,bo3.inputs.corpus,qual.pins.gate,qual.pins.outcomes].map(pin=>pinned(...pin)));
  const packed=await readFile(inputs.wallachia[0]);
  assert.equal(sha(packed),inputs.wallachia[1]);
  const [graph]=JSON.parse(gunzipSync(packed));
  assert.equal(sha(graph.content),graph.sha256);
  const leagues=native.map(s=>({league:s.leagueId,rows:s.series}));
  for (const s of JSON.parse(graph.content).snapshots) {
    leagues.push({league:s.edition,rows:s.series.map(r=>({id:String(r.series_id),start:r.start_time,
      teams:[r.team_id_1,r.team_id_2].map(String),maps:r.match_ids.map(String)}))});
  }
  const nativeById=new Map();
  for (const {league,rows} of leagues) for (const row of rows) {
    assert(!nativeById.has(row.id));
    nativeById.set(row.id,{...row,league});
  }
  const {history}=prepareReleaseHistory(inventory);
  const resolve=resolveRoster(history.identities);
  const proof=new Set(history.identities.filter(i=>i.provider==='opendota' && i.status==='verified' && i.evidenceRef).map(i=>i.externalAccountId));
  const usable=p=>proof.has(p.accountId) && resolve(p.accountId)?.playerId===p.playerId;
  const maps=new Map(history.maps.map(m=>[m.matchId,m]));
  const audits=new Map(corpus.audit.rows.map(a=>[a.providerSeriesId,a]));
  const accepted=[],held={};
  const hold=reason=>{held[reason]=(held[reason]??0)+1;};
  for (const g of corpus.plans.flatMap(p=>p.groups)) {
    const a=audits.get(g.providerSeriesId), n=nativeById.get(g.providerSeriesId);
    if (a.independence!=='exposed' || !a.terminalObserved || a.reasons.length) {hold('not_exposed_or_terminal');continue;}
    if (![1,3,5].includes(g.bestOf)) {hold('format');continue;}
    if (!n || !same(n.maps,g.maps.map(m=>m.id))) {hold('missing_native_membership');continue;}
    const verified=[];
    for (const m of g.maps) {
      const h=maps.get(m.id), o=m.outcome;
      if (!h || ![...h.teamA,...h.teamB].every(usable)) break;
      assert(m.isPro===true && h.isPro===true && o.status==='verified' && m.externalLeague===n.league);
      assert.equal(h.seriesKey,'opendota:'+n.id);
      assert.equal(h.payloadSha256,o.sourceEvidence.payloadSha256);
      assert.equal(h.startedAtUs,micros(m.startedAt));
      assert.equal(h.completedAtUs,micros(o.completedAt));
      assert.equal(h.teamAWon,o.teamAWon);
      assert.equal(m.radiant,o.teamAId);
      verified.push({id:m.id,start:h.startedAtUs,end:h.completedAtUs,radiant:m.externalRadiant,dire:m.externalDire,
        teamA:h.teamA.map(p=>p.accountId),teamB:h.teamB.map(p=>p.accountId),radiantWon:h.teamAWon});
    }
    if (verified.length!==g.maps.length) {hold('missing_verified_map_or_bindings');continue;}
    const item=completeSeries(n,g.bestOf,verified);
    if (!item) {hold('teams_clocks_or_terminal_score');continue;}
    const first=g.maps[0];
    assert([first.radiant,first.dire].includes(a.observedWinnerTeamId));
    assert.equal(item.winner,first.radiant===a.observedWinnerTeamId?first.externalRadiant:first.externalDire);
    accepted.push(item);
  }
  // The separately reviewed qualifier maps were absent from the frozen map inventory.
  const extra=verifyPage(outcomes,sourceQuery('outcomes',gate.allowed));
  assert.deepEqual(extra.map(r=>r.id).sort(),gate.allowed);
  const catalogue=verifyPage(gate.inputs.editions,sourceQuery('editions',['19089']));
  const supplemental=new Set(qual.accounts.filter(r=>r.status==='numeric_proof').map(r=>r.account));
  assert.deepEqual(qual.blockedSeries,[]);
  for (const [id,rows] of Map.groupBy(extra,r=>r.series)) {
    const n=nativeById.get(id), source=qualValve.series_infos.find(r=>String(r.series_id)===id);
    assert(n && source && n.league==='19089');
    const verified=rows.map(r=>{
      checkMap(r,catalogue.find(m=>m.id===r.id),outcomes.fetchedAt);
      assert(!maps.has(r.id));
      const accounts=r.players.map(([,account])=>account);
      assert(accounts.every(k=>supplemental.has(k) || (proof.has(k) && /^[1-9]\d*$/.test(resolve(k)?.playerId??''))));
      return {id:r.id,start:String(BigInt(r.start_time)*1000000n),end:String(BigInt(r.start_time+r.duration)*1000000n),
        radiant:r.radiant,dire:r.dire,teamA:accounts.slice(0,5),teamB:accounts.slice(5),radiantWon:r.radiant_win};
    });
    const item=completeSeries(n,({0:1,1:3,2:5})[source.series_type],verified);
    assert(item,'incomplete qualifier series '+id);
    accepted.push(item);
  }
  const byId=new Map(accepted.map(s=>[s.id,s])), ids=accepted.flatMap(s=>s.maps);
  assert.equal(byId.size,accepted.length);
  assert.equal(new Set(ids).size,ids.length);
  const bo5Ids=new Set(bo5.rows.map(r=>r.id)), bo3Leagues=new Set(bo3.rows.map(r=>r.edition));
  const targets=[
    ...bo3.rows.filter(r=>r.baseline).map(r=>({id:r.seriesId,league:r.edition,bestOf:3,cutoff:r.cutoffAtUs,teams:r.baseline})),
    ...bo5.rows.map(r=>({id:r.id,league:r.league,bestOf:5,cutoff:micros(r.start),teams:r}))
  ];
  const rows=targets.map(({teams,...target})=>{
    const n=nativeById.get(target.id);
    assert(n.league===target.league && BigInt(n.start)*1000000n===BigInt(target.cutoff));
    const keys=[teams.teamA,teams.teamB].map(t=>five(t.players.map(p=>p.account)));
    assert.equal(new Set(keys.flatMap(k=>k.split('/'))).size,10);
    const t={...target,keys};
    return {...t,frozen:priorFor(t,accepted,h=>t.bestOf===3?!bo3Leagues.has(h.league):!bo5Ids.has(h.id)),
      rolling:priorFor(t,accepted,()=>true)};
  });
  const formats=Object.fromEntries([3,5].map(n=>{
    const cohort=rows.filter(r=>r.bestOf===n);
    return [n,{all:summarize(cohort,byId),leagues:Object.fromEntries([...Map.groupBy(cohort,r=>r.league)].map(([id,group])=>[id,summarize(group,byId)]))}];
  }));
  assert.deepEqual([formats[3].all.frozen.targets,formats[5].all.frozen.targets],[128,23]);
  return {format:'series-five-history-v1',purpose:'development_only',deployable:false,independent:false,
    availability:'reconstructed_opening_fives_and_event_time_assumed',historyFormats:[1,3,5],
    inputs:{...inputs,inventory:qual.pins.inventory,corpus:bo3.inputs.corpus,gate:qual.pins.gate,outcomes:qual.pins.outcomes},
    leagueCount:leagues.length,held,formats,accepted,rows};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length);
  const result=await historyAudit(), bytes=JSON.stringify(result,null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes),result.accepted.length,result.formats[3].all,result.formats[5].all);
}
