import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {createDatabase} from '../../packages/db/dist/index.js';
import {historyAccountReviews,PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {resolveRoster} from './bo3-fresh-paired-replay.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {deriveGate,editionScopeSources} from './bo3-fresh-paired-screen.mjs';
import {sharedExposure} from './shared-exposure.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';

const parent=['.tools/s3-09-bo5-ten-team-lead-screen.json','57eada92972c1963ef42a74dca3243b86f5f6c7d83721bff6e520040a35a4032'];
const replay=['.tools/s3-09-bo5-history-replay.json','bf1d9645f3c8d2686bb84a6820e99a174ed73321bfcf3d491af7d699f8eeb90a'];
const league='17381', final='955586', base='.tools/bo5-epl-';
const save=async(path,value)=>{
  const bytes=JSON.stringify(value,null,2)+'\n';
  await writeFile(path,bytes,{flag:'wx'});
  return sha(bytes);
};

async function scope() {
  const previous=await pinned(...parent);
  const history=await pinned(...previous.sources.history);
  const target=history.rows.find(r=>r.series===final);
  const groups=previous.rows.find(r=>r.series===final).previous.filter(s=>!s.directOverlap);
  const ids=groups.flatMap(s=>s.maps).sort();
  assert.equal(new Set(ids).size,6);
  assert.equal(ids.length,6);
  assert.deepEqual(groups.map(s=>s.id).sort(),['954531','954790','955343']);
  return {previous,history,target,groups,ids};
}

// Verify a terminal two-map BO3 without exporting either winner.
function slotsQuery(groups) {
  const keys=groups.map(s=>s.id);
  assert(keys.every(id=>/^\d+$/.test(id)));
  return `WITH selected AS (SELECT * FROM matches WHERE leagueid=17381 AND series_id IN (${keys.join(',')})),
    closed AS (SELECT series_id, count(*)=2 AND bool_and(series_type=1 AND radiant_win IS NOT NULL)
      AND count(DISTINCT CASE WHEN radiant_win THEN radiant_team_id ELSE dire_team_id END)=1 AS terminal
      FROM selected GROUP BY series_id)
    SELECT m.match_id::text AS id,m.series_id::text AS series,m.leagueid::text AS league,m.start_time,m.duration,
      m.lobby_type,l.tier,m.radiant_team_id::text AS radiant,m.dire_team_id::text AS dire,c.terminal,
      (SELECT json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot)
       FROM player_matches p WHERE p.match_id=m.match_id) AS slots FROM selected m
       JOIN closed c USING(series_id) JOIN leagues l ON l.leagueid=m.leagueid ORDER BY m.match_id`;
}

async function capture() {
  const {ids,groups}=await scope();
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
    for(const [key,query] of Object.entries({membership:sourceQuery('membership',ids),
      editions:sourceQuery('editions',[league]),slots:slotsQuery(groups)})) {
      const path=base+key+'.json';
      try {verifyPage(JSON.parse(await readFile(path)),query); continue;}
      catch(e) {if(e.code!=='ENOENT') throw e;}
      const receipt=await requestExplorer(query,budget);
      verifyPage(receipt,query);
      await save(path,receipt);
    }
  } finally {await db.destroy();}
}

export function inspectGroup(native,maps,cutoff) {
  assert(native.series_type===1 && maps.length===2);
  const ordered=maps.toSorted((a,b)=>a.start_time-b.start_time);
  assert.deepEqual(ordered.map(m=>m.id),native.match_ids.map(String));
  assert.equal(ordered[0].start_time,native.start_time);
  let end=0;
  const teams=[String(native.team_id_1),String(native.team_id_2)].sort();
  assert(teams[0]!==teams[1] && teams.every(id=>/^[1-9]\d*$/.test(id)));
  const appearances=ordered.map(m=>{
    assert.deepEqual([m.radiant,m.dire].sort(),teams);
    assert(m.league===league && m.series===String(native.series_id) && m.lobby_type===1 &&
      ['professional','premium'].includes(m.tier) && m.terminal===true);
    assert(Number.isSafeInteger(m.start_time) && m.start_time>0 && m.start_time>=end &&
      Number.isSafeInteger(m.duration) && m.duration>0);
    end=m.start_time+m.duration;
    assert(end<cutoff,'series must complete strictly before the final');
    const accounts=lineup((m.slots??[]).map(([player_slot,account_id])=>({player_slot,account_id})));
    assert(accounts && accounts.every(id=>BigInt(id)<4294967295n),'incomplete or duplicate account slots');
    return {id:m.id,start:m.start_time,end,radiant:m.radiant,dire:m.dire,
      players:accounts.map((account,i)=>({slot:i<5?i:128+i-5,account}))};
  });
  return {id:String(native.series_id),teams,endedAt:new Date(end*1000).toISOString(),maps:appearances};
}

export function accountCoverage(players,groups,used,minimum) {
  const ids=groups.flatMap(g=>g.maps.map(m=>m.id));
  assert.equal(new Set(ids).size,ids.length,'duplicate history map');
  return players.map(p=>{
    const played=groups.flatMap(g=>g.maps.filter(m=>m.players.some(s=>s.account===p.account)).map(m=>m.id));
    const additional=played.filter(id=>!used.has(id));
    const eligible=groups.filter(g=>g.allowed).flatMap(g=>g.maps.filter(m=>additional.includes(m.id)).map(m=>m.id));
    return {slot:p.slot,account:p.account,before:p.usedMaps,played,additional,eligible,
      projected:p.usedMaps+eligible.length,shortage:Math.max(0,minimum-p.usedMaps-eligible.length)};
  });
}

// A completed two-map sweep cannot include a July lobby with a different team after the March final.
export function unrelatedUnbound(unknown,group,cutoff) {
  return unknown.length>0 && group.maps.every(m=>m.end<cutoff) && unknown.every(m=>
    m.league===league && Number.isSafeInteger(m.start_time) && m.start_time>cutoff &&
    [m.radiant,m.dire].some(team=>/^[1-9]\d*$/.test(team??'') && !group.teams.includes(team)));
}

async function readCapture(key) {
  const path=base+key+'.json',bytes=await readFile(path);
  return {pin:[path,sha(bytes)],data:JSON.parse(bytes)};
}
async function review() {
  const {previous,history,target,groups,ids}=await scope();
  const captures=Object.fromEntries(await Promise.all(['registry','membership','editions','slots','clocks'].map(async key=>
    [key,await readCapture(key)])));
  const inputs=Object.fromEntries(Object.entries(captures).map(([key,v])=>[key,v.data]));
  const native=await pinned(...history.inputs.epl);
  assert.equal(String(native.info.league_id),league);
  const baseline=(await pinned(...replay)).rows.find(r=>r.id===final);
  assert.equal(target.start,baseline.start);
  const used=new Set([...baseline.priorMapIds,...baseline.addedMapIds]);
  const rows=verifyPage(inputs.slots,slotsQuery(groups));
  assert.deepEqual(rows.map(m=>m.id).sort(),ids);
  const members=verifyPage(inputs.membership,sourceQuery('membership',ids));
  assert.deepEqual(members.map(m=>m.id).sort(),ids);
  for(const row of rows) {
    const {id,series,league,start_time,duration}=row;
    assert.deepEqual(members.find(m=>m.id===id),{id,series,league,start_time,duration});
  }
  const gate=await deriveGate(inputs,{maps:rows.map(r=>({id:r.id,league,end:r.start_time+r.duration}))});
  const catalogue=verifyPage(inputs.editions,sourceQuery('editions',[league]));
  const registered=new Set(inputs.registry.inventory.mapIds);
  const unknown=catalogue.filter(m=>!(/^[1-9]\d*$/.test(m.series)) && registered.has(m.id));
  const cutoff=Date.parse(target.start)/1000;
  const series=groups.map(s=>{
    const info=native.series_infos.filter(n=>String(n.series_id)===s.id);
    assert.equal(info.length,1);
    const group=inspectGroup(info[0],rows.filter(r=>r.series===s.id),cutoff);
    const initialHolds=gate.held.filter(m=>s.maps.includes(m.id));
    const unboundRuledOut=unrelatedUnbound(unknown,group,cutoff);
    const held=initialHolds.map(m=>({...m,reasons:m.reasons.filter(reason=>
      reason!=='UNBOUND_REGISTERED_MEMBER' || !unboundRuledOut)})).filter(m=>m.reasons.length);
    assert(s.maps.every(id=>gate.allowed.includes(id) || initialHolds.some(m=>m.id===id)));
    return {...group,allowed:!held.length,initialHolds,unboundRuledOut,held};
  });
  const players=accountCoverage(target.players,series,used,history.minimumRequired);
  const absent=new Set(players.filter(p=>!p.played.length).map(p=>p.account));
  const opening=await pinned(...history.inputs.receipt);
  const finalSlots=verifyPage(opening,opening.query).find(m=>m.id===target.firstMap);
  assert(finalSlots?.series===final && finalSlots.league===league);
  assert.deepEqual(finalSlots.players,players.map(p=>[p.slot,p.account]));
  const otherTeams=[...new Set(finalSlots.players.filter(([,id])=>absent.has(id))
    .map(([slot])=>slot<128?finalSlots.radiant:finalSlots.dire))];
  const protectedSeries=new Set(inputs.registry.inventory.openDotaSeriesIds);
  const otherTeamLeads=otherTeams.map(team=>{
    const prior=native.series_infos.filter(s=>s.start_time>=Date.parse(history.warmup)/1000 && s.start_time<cutoff &&
      s.match_ids.length && [s.team_id_1,s.team_id_2].map(String).includes(team));
    const clear=prior.filter(s=>!protectedSeries.has(String(s.series_id)) && s.match_ids.every(id=>!registered.has(String(id))));
    return {team,total:prior.length,withoutDirectOverlap:clear.map(s=>String(s.series_id))};
  });
  return {format:'bo5-epl-six-history-v1',registration:'f06ed57',developmentOnly:true,deployable:false,
    sources:{...editionScopeSources,parent,history:previous.sources.history,replay,valve:history.inputs.epl,opening:history.inputs.receipt,
      ...Object.fromEntries(Object.entries(captures).map(([k,v])=>[k,v.pin]))},
    registryAt:inputs.registry.observedAt,revisions:inputs.registry.revisions,seriesId:final,start:target.start,
    required:history.minimumRequired,unknown,series,players,otherTeamLeads,beforeReady:players.filter(p=>p.before>=history.minimumRequired).length,
    projectedReady:players.filter(p=>!p.shortage).length};
}
async function checkBindings() {
  const sources={
    result:['.tools/s3-09-bo5-epl-six.json','022ed865051ac5ab737a34a61e4868330d997dda737805a8aa08c250dbadeb64'],
    inventory:['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
    registry:['.tools/bo5-account-sources/sources.json.gz','691287e1752e985321b05c9cea558348e7a40b662a82a021e996001dbb290b58']
  };
  const result=await pinned(...sources.result), inventory=await pinned(...sources.inventory);
  const packed=await readFile(sources.registry[0]);
  assert.equal(sha(packed),sources.registry[1]);
  const registry=JSON.parse(gunzipSync(packed)).sources;
  const identities=inventory.source.identities, resolve=resolveRoster(identities);
  const proof=new Set(identities.filter(i=>i.provider==='opendota' && i.status==='verified' && i.evidenceRef)
    .map(i=>i.externalAccountId));
  const groups=result.series.map(g=>{
    const missing=new Set();
    for(const map of g.maps) {
      const bound=[];
      for(const {account} of map.players) {
        const verified=proof.has(account) && resolve(account);
        if(verified) bound.push(verified.playerId); else missing.add(account);
      }
      assert.equal(bound.length,new Set(bound).size,'two accounts assigned to one participant');
    }
    return {...g,missing:[...missing].sort(),allowed:g.allowed && missing.size===0};
  });
  const unresolved=[...new Set(groups.flatMap(g=>g.missing))].sort();
  const registryCheck=historyAccountReviews(registry.registry,unresolved,registry.reviewedAt);
  const players=accountCoverage(result.players.map(p=>({...p,usedMaps:p.before})),groups,
    new Set(result.players.flatMap(p=>p.played.filter(id=>!p.additional.includes(id)))),result.required);
  return {format:'bo5-epl-six-identity-audit-v1',sources,inventoryMultipart:'aaa543281cd1d473562bb2d9217fe94920d815a261f924aeef2609e1a24865c9',
    identityRevision:inventory.source.identityRevision,deployable:false,groups:groups.map(g=>({id:g.id,missing:g.missing,allowed:g.allowed})),
    sourceProofOnly:registryCheck.reviews.map(r=>r.accounts[0].accountId),withoutRegistryProof:registryCheck.unresolved,
    beforeReady:result.beforeReady,projectedReady:players.filter(p=>!p.shortage).length,players};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,out,...extra]=process.argv.slice(2);
  if(mode==='capture' && !out) await capture();
  else if(mode==='registry' && !out) console.log(await save(base+'registry.json',await sharedExposure(process.env.RESEARCH_DATABASE_URL)));
  else if(mode==='bindings' && out && !extra.length) console.log(await save(out,await checkBindings()));
  else {assert(mode==='review' && out && !extra.length);console.log(await save(out,await review()));}
}
