// Diagnostic only. Neither roster labels nor recurring Steam IDs prove a player link.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {text} from 'node:stream/consumers';
import {pathToFileURL} from 'node:url';
import {CatalogIdSchema,MapSteam32Schema} from '../../../packages/contracts/dist/index.js';
import {parseLeagueList} from '../../../apps/api/dist/modules/upcoming/recent-fives.js';
import {aliasSelect,inspectAliases} from '../account-alias-coverage.mjs';

export async function reviewSql(stage){
  CatalogIdSchema.parse(stage);
  const template=await readFile(new URL('organization-account-review.sql',import.meta.url),'utf8');
  const select=await aliasSelect();
  return '\\set stage '+stage+'\n'+template.replace('-- ALIAS_SELECT',()=>select);
}
const key=name=>name.normalize('NFKC').trim().toLowerCase();
const iso=value=>new Date(value).toISOString();
const day=86400000;
const id=value=>CatalogIdSchema.parse(value);
const signature=players=>players.map(p=>MapSteam32Schema.parse(p)).sort().join(',');

function fromArchive(row,asOf){
  assert(row.source_map===row.map&&row.provider_map===row.map&&row.nested_id===row.org);
  assert(iso(row.source_start)===iso(row.started_at)&&Date.parse(row.started_at)<Date.parse(row.fetched_at));
  assert(Date.parse(row.fetched_at)<=asOf&&/^[a-f0-9]{64}$/.test(row.digest));
  assert.deepEqual(row.slots,row.source_slots);
  assert.deepEqual(row.slots.map(p=>p[0]),[0,1,2,3,4,128,129,130,131,132]);
  assert(['radiant','dire'].includes(row.side));
  const all=row.slots.map(p=>MapSteam32Schema.parse(p[1]));
  assert(new Set(all).size===10);
  return {map:id(row.map),side:row.side,org:id(row.org),name:row.name,league:id(row.league),
    started:iso(row.started_at),observed:iso(row.fetched_at),source:'opendota',digest:row.digest,
    players:row.slots.filter(([slot])=>(slot<5)===(row.side==='radiant')).map(p=>p[1])};
}

function collect(leagues,archive,at){
  const seen=new Map();
  function add(hit){
    const k=hit.map+':'+hit.side;
    const prev=seen.get(k);
    if(prev){
      assert(prev.org===hit.org&&key(prev.name)===key(hit.name)&&prev.started===hit.started&&
        prev.league===hit.league&&signature(prev.players)===signature(hit.players),'conflicting_map');
      // Keep the accepted archive entry when the same map also occurs in the league cache.
      if(prev.source==='opendota'||prev.observed>=hit.observed)return;
    }
    seen.set(k,hit);
  }
  for(const row of archive.sides)add(fromArchive(row,Date.parse(archive.checkedAt)));
  for(const receipt of leagues){
    const list=parseLeagueList({...receipt,checked:new Date(receipt.checked)});
    assert(Date.parse(list.checkedAt)<=at);
    for(const map of list.maps){
      const start=Date.parse(map.startedAt);
      assert(start<at);
      if(start<at-30*day)continue;
      for(const s of map.sides)add({map:map.mapId,side:s.side,org:s.externalTeamId,name:s.name,league:list.leagueId,
        started:map.startedAt,observed:map.source.fetchedAt,source:'valve',digest:map.source.payloadSha256,
        players:s.players.map(p=>p.accountId)});
    }
  }
  return [...seen.values()];
}

export function review({coverage,stage,labels,leagues},archive,showPlayers=false){
  const {byTeam,report}=inspectAliases(coverage);
  const at=Date.parse(report.capturedAt);
  assert(archive.readOnly===true&&at<=Date.parse(archive.checkedAt));
  id(stage);
  const rows=coverage.scope.rows.filter(row=>row.stage===stage);
  assert(rows.length&&rows.every(r=>labels.includes(r.teamName)&&key(r.teamName)));
  assert(new Set(rows.map(r=>key(r.teamName))).size===rows.length);
  assert(report.sharedSingles===0&&report.reservedSingles===0,'contested_candidates');
  const sides=collect(leagues,archive,at);
  const teams=rows.map(row=>{
    const candidates=byTeam.get(stage+':'+row.team).filter(p=>p.history.length===1);
    const hits=sides.filter(s=>key(s.name)===key(row.teamName));
    assert(new Set(hits.map(s=>s.map)).size===hits.length,'ambiguous_side');
    const groups=new Map();
    for(const hit of hits){
      const k=[hit.org,hit.source,hit.league].join(':');
      if(!groups.has(k))groups.set(k,[]);
      groups.get(k).push(hit);
    }
    const counts=maps=>candidates.map(c=>maps.filter(m=>m.players.includes(c.history[0])).length);
    const supported=counts(hits).filter(n=>n>0).length;
    return {team:row.team,name:row.teamName,rosterSha256:row.sha256,fetchedAt:row.fetchedAt,
      singles:candidates.length,observed:supported,unassessed:hits.length?0:candidates.length,
      absent:hits.length?candidates.length-supported:0,
      ...(showPlayers?{players:candidates.map(c=>row.players.find(p=>p.id===c.id).name)}:{}),
      groups:[...groups.values()].map(maps=>{
        maps.sort((a,b)=>a.started.localeCompare(b.started)||a.map.localeCompare(b.map));
        const first=maps[0],n=counts(maps);
        return {organization:first.org,source:first.source,league:first.league,maps:maps.length,
          days:new Set(maps.map(m=>m.started.slice(0,10))).size,distinctFives:new Set(maps.map(m=>signature(m.players))).size,
          all:n.filter(v=>v===maps.length).length,some:n.filter(v=>v>0&&v<maps.length).length,none:n.filter(v=>!v).length,
          ...(showPlayers?{appearances:n}:{}),
          evidence:maps.map(({map,side,started,observed,digest})=>({map,side,started,observed,digest}))};
      })};
  });
  const sum=field=>teams.reduce((total,t)=>total+t[field],0);
  return {format:'organization-account-review-v1',stage,rosterSnapshotAt:report.capturedAt,
    archiveSnapshotAt:archive.checkedAt,leagueReceipts:leagues.map(r=>({league:r.league_id,
      checkedAt:iso(r.checked),digest:r.digest})),summary:{singles:sum('singles'),observed:sum('observed'),
      absent:sum('absent'),unassessed:sum('unassessed')},teams,automaticLinks:0};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    if(process.argv[2]==='--sql')process.stdout.write(await reviewSql(process.argv[3]));
    else if(['--summarize','--players'].includes(process.argv[2])){
      const lines=(await text(process.stdin)).trim().split(/\r?\n/);
      assert.equal(lines.length,2);
      console.log(JSON.stringify(review(JSON.parse(lines[0]),JSON.parse(lines[1]),process.argv[2]==='--players'),null,2));
    }else throw Error('usage');
  }catch{console.error('Invalid stage, incomplete audit or inconsistent map evidence.');process.exitCode=1;}
}
