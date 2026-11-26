import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {lineup} from './review-earlier-bo3-history.mjs';
import {eligibleGroups} from './review-bo3-dpc-history.mjs';
import {bindSeries} from './review-bo3-remaining-metadata.mjs';
import {bindChampionshipFinal} from './review-bo3-2020-calendar.mjs';

const dir=process.argv[2], out=process.argv[3];
assert(dir && out);
const hashes={};
async function input(path,pin) {
  const bytes=await readFile(path);
  const sha=createHash('sha256').update(bytes).digest('hex');
  if(pin) assert.equal(sha,pin);
  hashes[path.split(/[\\/]/).at(-1)]=sha;
  return JSON.parse(bytes);
}
const policy=await input('tools/research/bo3-historical-v2-policy.json','9a02b94044efb99da922f613c6302bd126f680aed012f186343da597c103c67d');
const schedule=await input('docs/evidence/s3-09-bo3-2023-schedule.json',policy.scheduleSha256);
const fixtures=await input(dir+'/s3-09-bo3-2023-schedule-input.json','f95fad2322164b0b9fc82e16d65d4ebbd8c9120402a65edbbca31f417e26bb1b');
const targets=await input(dir+'/s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925');
const history=await input(dir+'/s3-09-bo3-dpc-history-input.json','2a16cee5e25a7738e9352f51bfdb50e7a9e28ac0619158deb199d6b31cab81c8');
const current=await input(dir+'/bo3-v2-registry.json');
const prior=(await input(dir+'/verified-bo3-2020-calendar-input.json','a8868fc105d27d6575e97b55c3f20ff19d609bd2171b033dac01795d2c6dde47')).registry;
const identity=await input(dir+'/bo3-v2-identities.json');
const identityByAccount=new Map(identity.identities.map(i=>[i.account,i]));
const acceptable=a=>{const i=identityByAccount.get(a);return i && (i.status==='verified'||(i.status==='unknown'&&!i.observationIds.length));};
const inv=Object.fromEntries(Object.keys(prior.inventory).map(k=>[k,new Set([prior,current,fixtures.registry,targets].flatMap(r=>r.inventory[k]))]));
assert.deepEqual(schedule.editions.map(e=>e.leagueId),policy.primaryEditions);
const groups=Object.groupBy(targets.metadata.rows,m=>m.series_id);
const rosters=Object.groupBy(targets.accounts.rows,p=>p.match_id);
const teams=new Map(fixtures.teams.rows.map(m=>[m.match_id,m]));
const registeredMapIds=new Set(), registeredSeries=new Set();
for(const g of targets.grids) for(const n of [...g.grid.nodes,...g.grid.infos]){
  for(const map of n.maps)registeredMapIds.add(map);
  if(n.seriesId)registeredSeries.add(n.seriesId);
}
const dpc=history.batches.flatMap(b=>JSON.parse(b.body).rows);
const leagues=new Set(JSON.parse(history.catalogue.body).rows.filter(l=>['professional','premium'].includes(l.tier)).map(l=>l.leagueid));
assert.equal(leagues.size,36);
const {accepted}=eligibleGroups(dpc,{maps:new Set([...inv.mapIds,...registeredMapIds]),series:new Set([...inv.openDotaSeriesIds,...registeredSeries])},leagues,new Map());
const cleanHistory=new Set(accepted.filter(g=>g.accounts.flat().every(acceptable)).map(g=>g.series));
const historyMaps=dpc.filter(m=>cleanHistory.has(m.series_id));
assert(historyMaps.every(m=>!registeredMapIds.has(m.match_id)&&!policy.primaryEditions.includes(String(m.leagueid))));
const disclosures={
  '15439':{stage:10738,witnesses:[['787859',[130354,130768]]]},
  '15739':{stage:11981,witnesses:[['842055',[128439,1654]],['842059',[130768,132234]]]},
  '15728':{stage:12207,witnesses:[['859106',[130768,133180]]]}
};
function reaches(nodes,from,to,seen=new Set()){
  if(from===to)return true;
  if(!from||seen.has(from))return false;
  const n=nodes.get(from);
  if(!n)return false;
  seen.add(from);
  return reaches(nodes,n.win,to,seen)||reaches(nodes,n.loss,to,seen);
}
const rows=[];
for(const e of schedule.editions){
  const full=fixtures.editions.find(v=>v.leagueId===e.leagueId);
  const grid=targets.grids.find(v=>v.leagueId===e.leagueId).grid;
  const disclosure=disclosures[e.leagueId],witnesses=[];
  let nodes;
  if(disclosure){
    const raw=await input(dir+'/bo3-v2-bracket-'+e.leagueId+'.json');
    nodes=new Map(raw.nodes.map(n=>[n.node,n])); assert.equal(nodes.size,raw.nodes.length);
    for(const [id,participants] of disclosure.witnesses){
      const f=full.meetings.rows.find(f=>String(f.id)===id);
      assert.equal(f.stage,disclosure.stage);assert.deepEqual(f.opponents.map(o=>o.id).sort(),[...participants].sort());
      let node;
      if(f.format===5)node=bindChampionshipFinal(targets.metadata.rows.filter(m=>String(m.leagueid)===e.leagueId),{grid,nodes:raw.nodes},f);
      else {
        const report=e.meetings.find(m=>m.meetingId===id);
        assert(report.candidates.length===1);
        node=raw.nodes.find(n=>String(n.series)===report.candidates[0]);
      }
      assert(node);witnesses.push({id,node,participants,start:Date.parse(f.beginAt)});
    }
  }
  for(const m of e.meetings){
    const f=full.meetings.rows.find(f=>String(f.id)===m.meetingId);
    const matched=m.status==='matched_candidate', series=m.parallelBinding?.seriesId??(m.candidates.length===1?m.candidates[0]:null);
    const maps=(groups[series]??[]).toSorted((a,b)=>Number(a.start_time)-Number(b.start_time));
    const row={editionId:e.leagueId,meetingId:m.meetingId,seriesId:series,status:'unavailable',reason:'UNRESOLVED_MEMBERSHIP'};
    rows.push(row);
    const exclude=reason=>Object.assign(row,{status:'excluded',reason});
    if(m.status==='previously_seen'||inv.pandaScoreMeetingIds.has(m.meetingId)||witnesses.some(w=>w.id===m.meetingId)){exclude('PRIOR_EXPOSURE');continue;}
    if(m.status==='technical'){exclude('TECHNICAL');continue;}
    if(!matched)continue;
    const binding=bindSeries(maps.map(m=>m.match_id),grid);
    assert(!binding.issues.length && binding.nodes[0].seriesId===series);
    row.mapIds=maps.map(m=>m.match_id);
    if(inv.openDotaSeriesIds.has(series)||row.mapIds.some(id=>inv.mapIds.has(id))){exclude('EXPOSED_SIBLING_OR_SERIES');continue;}
    if(disclosure?.stage===f.stage) {
      const node=nodes.get(Number(binding.nodes[0].nodeId));
      const related=witnesses.filter(w=>f.opponents.some(o=>w.participants.includes(o.id)));
      const forced=related.some(w=>Date.parse(f.endAt)<=w.start && node &&
        reaches(nodes,node.win,w.node.node)!==reaches(nodes,node.loss,w.node.node));
      if(forced){exclude('IMPLIED_BY_KNOWN_BRACKET');continue;}
      if(related.length){row.reason='AMBIGUOUS_PLACEMENT';continue;}
    }
    const ten=lineup(rosters[maps[0].match_id]??[]);
    const pair=teams.get(maps[0].match_id);
    if(!ten||!ten.every(acceptable)){row.reason='ACCOUNT_UNAVAILABLE_OR_CONFLICT';continue;}
    assert(pair && maps.length>=2 && maps.length<=3);
    const [teamAId,teamBId]=[pair.radiant_team_id,pair.dire_team_id].sort((a,b)=>Number(a)-Number(b));
    assert(BigInt(teamAId)>0n && BigInt(teamAId)<BigInt(teamBId));
    if(!maps.every(m=>{const t=teams.get(m.match_id);return t&&[t.radiant_team_id,t.dire_team_id].sort().join() === [teamAId,teamBId].sort().join();})){
      row.reason='TEAM_MEMBERSHIP_UNVERIFIED';continue;
    }
    const aRadiant=pair.radiant_team_id===teamAId;
    const first=Number(maps[0].start_time),last=Math.max(...maps.map(m=>Number(m.start_time)+m.duration));
    assert(first*1000>=Date.parse(policy.from)&&last*1000<Date.parse(policy.completedStrictlyBefore));
    Object.assign(row,{status:'candidate',reason:null,teamAId,teamBId,a:ten.slice(aRadiant?0:5,aRadiant?5:10),
      b:ten.slice(aRadiant?5:0,aRadiant?10:5),start:first,end:last});
  }
}
assert.equal(rows.length,schedule.summary.denominator);
await writeFile(out,JSON.stringify({format:'historical-bo3-v2-blind-inventory',hashes,revisions:current.revisions,
  historyMaps:historyMaps.map(m=>({id:m.match_id,league:m.leagueid,series:m.series_id,start:m.start_time,end:m.start_time+m.duration,
    radiant:String(m.radiant_team_id),dire:String(m.dire_team_id),players:lineup(m.slots)})),rows})+'\n',{flag:'wx'});
console.log(rows.length,historyMaps.length,Object.entries(Object.groupBy(rows,r=>r.reason??r.status)).map(([k,v])=>[k,v.length]));
