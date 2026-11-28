import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';
import {resolveRoster} from './bo3-fresh-paired-replay.mjs';
import {scoreSeries} from './bo5-blast6-final.mjs';

const pins={
  archive:['.tools/bo5-inventory-20261128/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a'],
  inventory:['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
  dl25:['.tools/s3-01-e1-valve-league.json','a68314d2ce0d563e270338d12a0ba82a4be500e7ae3d327814b8ff6a5cb65e26']
};
const resumed={
  providers:['954249','954819'],
  maps:['8197688531','8197793601','8197912154','8200366179','8200463236'],
  excludedLobbies:['8198039682','8198212927','8200358448'],
  resultUrl:'https://blast.tv/dota/tournaments/dreamleague-season-25/series/7cab9e01/tundra-spirit',
  resumedUrl:'https://blast.tv/dota/news/team-spirit-wins-dreamleague-season-25',
  lobbyUrl:'https://liquipedia.net/dota2/DreamLeague/Season_25'
};
const same=(a,b)=>a.length===b.length && a.toSorted().join('/')===b.toSorted().join('/');
const iso=s=>new Date(s*1000).toISOString();

export function inspectMaps(ids,source,series,league,teams,fetchedAt) {
  const missing=ids.filter(id=>!source.has(id));
  const invalid=[],maps=[];
  for(const id of ids) {
    const row=source.get(id);
    if(!row) continue;
    if(row.league!==league || !series.includes(row.series) || !same([row.radiant,row.dire],teams) ||
       row.lobby_type!==1 || !['professional','premium'].includes(row.tier) || typeof row.radiant_win!=='boolean' ||
       !Number.isSafeInteger(row.start_time) || row.start_time<=0 || !Number.isSafeInteger(row.duration) || row.duration<=0 ||
       (row.start_time+row.duration)*1000>Date.parse(fetchedAt)) {
      invalid.push(id);
      continue;
    }
    maps.push({id,providerSeries:row.series,startedAt:iso(row.start_time),endedAt:iso(row.start_time+row.duration),
      winner:row.radiant_win?row.radiant:row.dire});
  }
  maps.sort((a,b)=>a.startedAt.localeCompare(b.startedAt));
  if(missing.length || invalid.length) return {status:'missing_or_unverified_maps',missing,invalid,maps};
  if(maps.length<3 || maps.length>5) return {status:'insufficient_maps_for_bo5',maps};
  const chronological=maps.every((m,i)=>i===0 || m.startedAt>=maps[i-1].endedAt);
  if(!chronological) return {status:'overlapping_lobbies',maps};
  let score;
  try { score=scoreSeries(maps,teams); }
  catch(error) {
    if(error.code!=='ERR_ASSERTION') throw error;
    return {status:'unverified_terminal_score',maps};
  }
  return {status:'verified_maps_and_score',maps,score};
}

function openingCoverage(row,identity) {
  if(!row || !Array.isArray(row.players)) return null;
  const slots=row.players.map(([slot])=>slot);
  const ids=row.players.map(([,id])=>id);
  const tenAccounts=slots.join() === '0,1,2,3,4,128,129,130,131,132' &&
    new Set(ids).size===10 && ids.every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id) && Number(id)<4294967295);
  return {tenAccounts,verifiedAccounts:tenAccounts?ids.filter(identity).length:0};
}

async function run(mode,file,out) {
  const [archive,corpus,inventory,dl25]=await Promise.all(Object.values(pins).map(p=>pinned(...p)));
  const incomplete=archive.local.filter(r=>r.exposed && !r.fullSeries && r.leagueId!=='19099');
  assert.equal(incomplete.length,11);
  const groups=new Map(corpus.plans.flatMap(p=>p.groups).map(g=>[g.providerSeriesId,g]));
  const audits=new Map(corpus.audit.rows.map(a=>[a.providerSeriesId,a]));
  const leaguePins={},entries=[];
  for(const item of incomplete) {
    const path='.tools/bo5-inventory-20261128/league-'+item.leagueId+'.json';
    leaguePins[item.leagueId]=[path,archive.inputs[path]];
    const native=await pinned(...leaguePins[item.leagueId]);
    const first=groups.get(item.seriesId).maps[0];
    const teams=[first.externalRadiant,first.externalDire].toSorted();
    assert.equal(audits.get(item.seriesId).independence,'exposed');
    const neighbors=native.series.filter(s=>same(s.teams,teams)).map(s=>({series:s.id,maps:s.maps}));
    const matched=neighbors.find(s=>s.series===item.seriesId);
    assert(matched && same(matched.maps,item.nativeMapIds) && item.mapIds.every(id=>matched.maps.includes(id)));
    const split=item.seriesId==='954819';
    const ids=split?resumed.maps:matched.maps;
    const series=split?resumed.providers:[item.seriesId];
    if(split) {
      assert.equal(String(dl25.info.league_id),item.leagueId);
      assert(series.every(id=>audits.get(id).independence==='exposed'));
      const nativePair=dl25.series_infos.filter(s=>s.series_type===2 && same([s.team_id_1,s.team_id_2].map(String),teams));
      assert(same(nativePair.flatMap(n=>n.match_ids),[...resumed.maps,...resumed.excludedLobbies]));
    }
    entries.push({id:item.seriesId,edition:item.name,league:item.leagueId,teams,ids,series,
      originalMaps:item.mapIds,neighbors,split});
  }
  const ids=entries.flatMap(r=>r.ids).sort();
  assert.equal(new Set(ids).size,ids.length,'map belongs to multiple targets');
  const query=sourceQuery('outcomes',ids);
  if(mode==='capture') {
    assert(!out);
    const db=createDatabase(process.env.DATABASE_URL);
    try {
      const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
        daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
      const receipt=await requestExplorer(query,budget);
      verifyPage(receipt,query);
      await writeFile(file,JSON.stringify(receipt)+'\n',{flag:'wx'});
    } finally {await db.destroy();}
    return;
  }
  assert.equal(mode,'review');
  const bytes=await readFile(file), receipt=JSON.parse(bytes);
  const source=new Map(verifyPage(receipt,query).map(m=>[m.id,m]));
  assert([...source.keys()].every(id=>ids.includes(id)));
  const proof=new Set(inventory.source.identities.filter(i=>i.provider==='opendota' && i.status==='verified' && i.evidenceRef)
    .map(i=>i.externalAccountId));
  const resolve=resolveRoster(inventory.source.identities);
  const previouslyVerified=new Map([...groups.values()].flatMap(g=>g.maps)
    .filter(m=>m.isPro && m.outcome.status==='verified').map(m=>[m.id,m]));
  const rows=entries.map(e=>{
    const result=inspectMaps(e.ids,source,e.series,e.league,e.teams,receipt.fetchedAt);
    for(const map of result.maps) {
      const previous=previouslyVerified.get(map.id);
      if(!previous) continue;
      assert.equal(map.providerSeries,previous.linkedProviderSeriesId);
      assert.equal(map.startedAt,previous.startedAt);
      assert.equal(map.endedAt,previous.outcome.completedAt);
      assert.equal(map.winner,previous.outcome.teamAWon?previous.externalRadiant:previous.externalDire);
    }
    const first=result.status==='verified_maps_and_score'?result.maps[0].id:null;
    if(e.split) {
      assert.equal(first,resumed.maps[0]);
      assert.deepEqual(result.score,{'7119388':3,'8291895':2});
      assert.deepEqual(result.maps.map(m=>m.id),resumed.maps);
    }
    return {...e,...result,firstMap:first,firstMapChanged:first===null?null:first!==e.originalMaps[0],
      coverage:openingCoverage(source.get(first),id=>proof.has(id) && /^[1-9]\d*$/.test(resolve(id)?.playerId??''))};
  });
  const report={format:'bo5-incomplete-audit-v1',purpose:'development_archive_reconciliation',registration:'68cec3f',
    independent:false,deployable:false,inputs:{...pins,leagues:leaguePins,receipt:[file,sha(bytes)]},
    resumedFinal:resumed,summary:Object.fromEntries([...Map.groupBy(rows,r=>r.status)].map(([k,v])=>[k,v.length])),rows};
  const output=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,output,{flag:'wx'});
  console.log(sha(output),report.summary);
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,file,out,...extra]=process.argv.slice(2);
  assert(file && !extra.length);
  await run(mode,file,out);
}
