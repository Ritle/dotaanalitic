import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';
import {queryFor,screenSeries} from './bo5-history-shortfall.mjs';
import {resolveRoster} from './bo3-fresh-paired-replay.mjs';
import {reservedEditions,editionScopeSources,deriveGate} from './bo3-fresh-paired-screen.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';

const inputs={
  previous:['.tools/s3-09-bo5-epl-six.json','022ed865051ac5ab737a34a61e4868330d997dda737805a8aa08c250dbadeb64'],
  baseline:['.tools/s3-09-bo5-history-replay.json','bf1d9645f3c8d2686bb84a6820e99a174ed73321bfcf3d491af7d699f8eeb90a'],
  reconciled:['.tools/s3-09-bo5-reconciled-replay.json','3b418366f489cce03d9df219a3028616fc8a6a66e7ab2cba175b44a27b98bc8e'],
  archive:['.tools/s3-09-bo5-ten-final-history.json','897e04e9950a34d33eebcdf62a0590079d4318635608dbe2c7ac7db67a187c33']
};
const file=key=>'.tools/mouz-'+key+'.json';
async function read(key,sources) {
  const path=file(key), bytes=await readFile(path);
  sources[key]=[path,sha(bytes)];
  return JSON.parse(bytes);
}

export function selectSeries(groups,players) {
  const remaining=new Map(players.map(p=>[p.account,p.shortage]));
  const chosen=[];
  const ordered=groups.filter(g=>!g.reasons.length).toSorted((a,b)=>
    Number(b.bound)-Number(a.bound) || b.end-a.end || a.series.localeCompare(b.series));
  for(const group of ordered) {
    if(!group.maps.some(m=>m.accounts.some(id=>remaining.get(id)>0))) continue;
    chosen.push(group);
    for(const m of group.maps) for(const id of m.accounts) {
      if(remaining.has(id)) remaining.set(id,remaining.get(id)-1);
    }
  }
  return chosen;
}

async function inspect() {
  const sources={...inputs,...editionScopeSources};
  const [prior,baseline,reconciled,archive]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  const players=prior.players.filter(p=>p.shortage), cutoff=Date.parse(prior.start)/1000;
  const scope=new Set(players.map(p=>p.account)), warmup=Date.parse(reconciled.warmup)/1000;
  const registry=await read('reserves',sources), source=await read('source',sources);
  const rows=verifyPage(source,queryFor(players.map(p=>({account:p.account,cutoff})),warmup));
  assert(rows.length && rows.every(m=>m.total===rows.length));
  const target=baseline.rows.find(r=>r.id===prior.seriesId);
  assert.equal(target.start,prior.start);
  const used=new Set([...target.priorMapIds,...target.addedMapIds]);
  const blocked=new Set([...registry.inventory.mapIds,...registry.inventory.openDotaSeriesIds.map(id=>'opendota:'+id),
    ...reconciled.excludedIds,...reconciled.excludedSeries]);
  sources.inventory=reconciled.inputs.inventory;
  const identities=(await pinned(...sources.inventory)).source.identities;
  const resolve=resolveRoster(identities);
  const proof=new Set(identities.filter(i=>i.provider==='opendota' && i.status==='verified' && i.evidenceRef).map(i=>i.externalAccountId));
  const identity=id=>proof.has(id) && /^[1-9]\d*$/.test(resolve(id)?.playerId??'')?resolve(id).playerId:null;
  const reserved=await reservedEditions();
  const groups=[];
  for(const maps of Map.groupBy(rows,m=>m.league+'/'+m.series).values()) {
    const {league,series}=maps[0];
    if(league===target.league) continue;
    const reasons=screenSeries(maps,cutoff,warmup,blocked,id=>id);
    if(reserved.has(league)) reasons.push('RESERVED_EDITION');
    if(maps.some(m=>used.has(m.id))) reasons.push('ALREADY_USED_MEMBER');
    const bound=!screenSeries(maps,cutoff,warmup,new Set(),identity).includes('UNVERIFIED_LINEUP');
    groups.push({league,series,reasons,bound,end:Math.max(...maps.map(m=>m.start_time+m.duration)),
      missing:[...new Set(maps.flatMap(m=>(m.players??[]).map(([,id])=>id)).filter(id=>id && !identity(id)))].sort(),
      maps:maps.map(m=>({id:m.id,start:m.start_time,end:m.start_time+m.duration,radiant:m.radiant,dire:m.dire,
        accounts:(m.players??[]).map(([,id])=>id).filter(id=>scope.has(id))}))});
  }
  const archivePlayers=archive.rows.find(r=>r.series===prior.seriesId).players;
  const summary=players.map(p=>{
    const maps=groups.flatMap(g=>g.maps.filter(m=>m.accounts.includes(p.account)));
    const player=archivePlayers.find(a=>a.account===p.account);
    return {account:p.account,name:player.registryAlias,before:p.before,shortage:p.shortage,
      outsideEdition:maps.length,archiveIds:player.extraWindowIds,
      archiveMatchedOutside:player.extraWindowIds.filter(id=>maps.some(m=>m.id===id))};
  });
  return {sources,groups,players:summary,registry,sourceRows:rows.length,prior,archive};
}

async function main(mode,out) {
  const {sources,groups,players,registry,sourceRows,prior,archive}=await inspect();
  const candidates=groups.filter(g=>!g.reasons.length);
  if(mode==='inspect') {
    console.log({players,candidates});return;
  }
  const maps=candidates.flatMap(g=>g.maps.map(m=>({id:m.id,league:g.league,end:m.end}))).sort((a,b)=>a.id.localeCompare(b.id));
  const ids=maps.map(m=>m.id), leagues=[...new Set(maps.map(m=>m.league))];
  const queries=maps.length?{membership:sourceQuery('membership',ids),editions:sourceQuery('editions',leagues),
    terminal:terminalQuery(candidates.map(g=>g.series))}:{};
  if(mode==='capture') {
    const db=createDatabase(process.env.DATABASE_URL);
    try {
      const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
        daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
      for(const [key,query] of Object.entries(queries)) {
        try {verifyPage(await read(key,{}),query);continue;} catch(e) {if(e.code!=='ENOENT') throw e;}
        const receipt=await requestExplorer(query,budget);
        verifyPage(receipt,query);
        await writeFile(file(key),JSON.stringify(receipt)+'\n',{flag:'wx'});
      }
    } finally {await db.destroy();}
    return;
  }
  assert.equal(mode,'review');
  if(maps.length) {
    const data={registry};
    for(const key of ['membership','editions','terminal','clocks']) data[key]=await read(key,sources);
    const members=verifyPage(data.membership,queries.membership);
    assert.deepEqual(members.map(m=>m.id).sort(),ids);
    const catalogue=new Map(verifyPage(data.editions,queries.editions).map(m=>[m.id,m]));
    for(const group of candidates) for(const map of group.maps) {
      const row=catalogue.get(map.id);
      assert(row && row.league===group.league && row.series===group.series);
      assert.deepEqual([row.start_time,row.start_time+row.duration,row.radiant,row.dire],
        [map.start,map.end,map.radiant,map.dire]);
    }
    const gate=await deriveGate(data,{maps});
    const terminals=verifyPage(data.terminal,queries.terminal);
    assert.deepEqual(terminals.map(t=>t.id).sort(),candidates.map(g=>g.series).sort());
    for(const g of candidates) {
      const terminal=terminals.find(t=>t.id===g.series);
      assert.equal(terminal.n,g.maps.length);
      if(terminal.terminal!==true) g.reasons.push('INCOMPLETE_TERMINAL_SCORE');
      for(const m of g.maps) {
        const held=gate.held.find(h=>h.id===m.id);
        if(held) g.reasons.push(...held.reasons);
        else assert(gate.allowed.includes(m.id));
      }
      g.reasons=[...new Set(g.reasons)];
    }
  }
  const chosen=selectSeries(groups,players);
  for(const p of players) {
    const count=gs=>gs.flatMap(g=>g.maps).filter(m=>m.accounts.includes(p.account)).length;
    p.withVerifiedLinks=p.before+count(chosen.filter(g=>g.bound));
    p.ifAllLinked=p.before+count(chosen);
  }
  const report={format:'bo5-mouz-history-v1',registration:'b47a342',independent:false,deployable:false,newOutcomesRead:false,
    final:prior.seriesId,cutoff:prior.start,minimum:prior.required,registryAt:registry.observedAt,
    revisions:registry.revisions,sourceRows,inventoryMultipart:archive.inventoryMultipart,sources,players,
    selected:chosen.map(g=>g.series),groups};
  const bytes=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes),report.selected,players);
}

export function terminalQuery(ids) {
  assert(ids.length && ids.every(id=>/^[1-9]\d*$/.test(id)) && new Set(ids).size===ids.length);
  // Check that the clinching win occurred on the last map; expose only completion.
  return `WITH games AS (SELECT series_id,series_type,radiant_win,
    CASE WHEN radiant_win THEN radiant_team_id WHEN NOT radiant_win THEN dire_team_id END AS team,
    row_number() OVER(PARTITION BY series_id ORDER BY start_time DESC,match_id DESC) AS rev
    FROM matches WHERE series_id IN (${ids.join(',')})),
    scores AS (SELECT series_id,series_type,team,count(*) AS wins,count(*) FILTER(WHERE rev>1) AS earlier
      FROM games GROUP BY series_id,series_type,team)
    SELECT series_id::text AS id,sum(wins)::int AS n,
      (bool_and(team IS NOT NULL) AND count(DISTINCT series_type)=1 AND
      CASE WHEN min(series_type)=3 THEN sum(wins)=2 ELSE max(wins)=min(series_type)+1 AND
      max(earlier)<min(series_type)+1 END) AS terminal FROM scores GROUP BY series_id ORDER BY series_id`;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main(...process.argv.slice(2));
