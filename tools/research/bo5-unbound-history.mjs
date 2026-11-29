import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';
import {verifyPage} from './bo3-fresh-paired-source.mjs';

const parent=['.tools/s3-09-bo5-mouz-history.json','55a168c037a32476ca53082f430e7c4b78f6196c8ba87f3358b11f6850b55995'];
const sourcePath='.tools/bo5-unbound-opendota.json';
const registryPath='.tools/bo5-unbound-registry.json';
const valvePath=league=>'.tools/bo5-unbound-valve-'+league+'.json';
const valveUrl=league=>'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+league+'&delay_seconds=0';
const start=Date.parse('2024-01-01T00:00:00Z')/1000;
const numeric=id=>typeof id==='string' && /^[1-9]\d*$/.test(id);

async function loadScope() {
  const prior=await pinned(...parent);
  const players=prior.players.filter(p=>p.ifAllLinked===0);
  assert.deepEqual(players.map(p=>p.name),['Copy','Lelis']);
  const accounts=players.map(p=>p.account);
  const controls=players[0].archiveMatchedOutside.filter(id=>players.every(p=>p.archiveMatchedOutside.includes(id)));
  assert(controls.length>0 && [...controls,...accounts].every(numeric));
  return {prior,accounts,controls,cutoff:Date.parse(prior.cutoff)/1000};
}

function queryFor({accounts,controls,cutoff}) {
  assert(Number.isSafeInteger(cutoff) && cutoff>start && [...accounts,...controls].every(numeric));
  return `SELECT m.match_id::text AS id,m.leagueid::text AS league,m.series_id::text AS series,
    m.start_time,m.duration,m.lobby_type,l.tier,
    array_agg(DISTINCT p.account_id::text ORDER BY p.account_id::text) AS accounts,
    count(*) OVER()::int AS total
    FROM matches m JOIN player_matches p ON p.match_id=m.match_id JOIN leagues l ON l.leagueid=m.leagueid
    WHERE p.account_id IN (${accounts.join(',')}) AND m.lobby_type=1 AND l.tier IN ('professional','premium')
      AND m.duration>0 AND m.start_time>=${start} AND m.start_time+m.duration<${cutoff}
      AND m.radiant_win IS NOT NULL AND (COALESCE(m.series_id,0)<=0 OR m.match_id IN (${controls.join(',')}))
    GROUP BY m.match_id,m.leagueid,m.series_id,m.start_time,m.duration,m.lobby_type,l.tier
    ORDER BY m.match_id LIMIT 2999`;
}

export function classify(rows,{controls,accounts,cutoff}) {
  assert.deepEqual(rows.filter(m=>controls.includes(m.id)).map(m=>m.id).sort(),controls.toSorted(),'missing control map');
  const candidates=[];
  for(const m of rows) {
    assert.equal(m.total,rows.length,'truncated result');
    assert(numeric(m.id) && numeric(m.league) && m.lobby_type===1 && ['professional','premium'].includes(m.tier));
    assert(Number.isSafeInteger(m.start_time) && Number.isSafeInteger(m.duration) && m.duration>0 &&
      m.start_time>=start && m.start_time+m.duration<cutoff);
    assert(m.accounts.length && m.accounts.every(id=>accounts.includes(id)) && new Set(m.accounts).size===m.accounts.length);
    if(controls.includes(m.id)) {
      assert(numeric(m.series),'control series changed');
      assert.deepEqual(m.accounts.toSorted(),accounts.toSorted(),'control player missing');
    } else {
      assert(m.series===null || (typeof m.series==='string' && /^(0|-[1-9]\d*)$/.test(m.series)));
      candidates.push(m);
    }
  }
  return candidates;
}

export function leagueProjection(raw,league) {
  assert.equal(String(raw.info.league_id),league);
  assert(Array.isArray(raw.series_infos) || Array.isArray(raw.node_groups),'missing Valve catalogue');
  const groups=[];
  // Some legacy brackets have no series ID. Preserve separate nodes, even for the same teams.
  function walk(group) {
    for(const n of group.nodes??[]) {
      if(!n.matches?.length) continue;
      groups.push({source:'node',id:String(n.series_id??0),node:String(n.node_id??0),
        complete:n.is_completed===true,maps:n.matches.map(m=>String(m.match_id))});
    }
    for(const child of group.node_groups??[]) walk(child);
  }
  for(const root of raw.node_groups??[]) walk(root);
  for(const s of raw.series_infos??[]) {
    if(s.match_ids?.length) groups.push({source:'series',id:String(s.series_id??0),maps:s.match_ids.map(String)});
  }
  assert(groups.some(g=>g.maps.some(numeric)),'empty Valve map catalogue');
  assert(groups.every(g=>g.maps.every(id=>numeric(id) || id==='0')),'invalid Valve map identifier');
  return {league,name:raw.info.name,groups};
}

export function checkMembership(map,projection,inventory) {
  assert.equal(projection.league,map.league);
  const membership=projection.groups.filter(g=>g.maps.includes(map.id));
  const mapIds=[...new Set([map.id,...membership.flatMap(g=>g.maps.filter(numeric))])].sort();
  const seriesIds=[...new Set(membership.map(g=>g.id).filter(numeric))].sort();
  const heldMaps=mapIds.filter(id=>inventory.mapIds.includes(id));
  const heldSeries=seriesIds.filter(id=>inventory.openDotaSeriesIds.includes(id));
  return {id:map.id,league:map.league,membership,mapIds,heldMaps,heldSeries,
    status:heldMaps.length || heldSeries.length?'excluded':'requires_further_verification'};
}

async function main(mode,out) {
  const scope=await loadScope(), query=queryFor(scope);
  if(mode==='capture') {
    try {
      const cached=JSON.parse(await readFile(sourcePath));
      classify(verifyPage(cached,query),scope);
      return;
    } catch(e) {if(e.code!=='ENOENT') throw e;}
    const db=createDatabase(process.env.DATABASE_URL);
    try {
      const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
        daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
      const receipt=await requestExplorer(query,budget);
      const candidates=classify(verifyPage(receipt,query),scope);
      await writeFile(sourcePath,JSON.stringify(receipt)+'\n',{flag:'wx'});
      console.log({maps:candidates.length,leagues:[...new Set(candidates.map(m=>m.league))]});
    } finally {await db.destroy();}
    return;
  }
  const bytes=await readFile(sourcePath);
  const receipt=JSON.parse(bytes), rows=verifyPage(receipt,query), candidates=classify(rows,scope);
  const leagues=[...new Set(candidates.map(m=>m.league))];
  if(mode==='valve') {
    for(const league of leagues) {
      const url=valveUrl(league), path=valvePath(league);
      try {const cached=JSON.parse(await readFile(path));assert.equal(cached.url,url);continue;}
      catch(e) {if(e.code!=='ENOENT') throw e;}
      await delay(1000);
      const response=await fetch(url,{signal:AbortSignal.timeout(30000),redirect:'error'});
      assert.equal(response.status,200,'Valve HTTP '+response.status);
      const body=Buffer.from(await response.arrayBuffer());
      const snapshot={url,fetchedAt:new Date().toISOString(),rawSha256:sha(body),...leagueProjection(JSON.parse(body),league)};
      await writeFile(path,JSON.stringify(snapshot)+'\n',{flag:'wx'});
    }
    return;
  }
  assert.equal(mode,'review');
  const regBytes=await readFile(registryPath), registry=JSON.parse(regBytes);
  assert(registry.revisions.length && Number.isFinite(Date.parse(registry.observedAt)));
  const sources={parent,opendota:[sourcePath,sha(bytes)],registry:[registryPath,sha(regBytes)]};
  const projections=new Map();
  for(const league of leagues) {
    const path=valvePath(league), data=await readFile(path), record=JSON.parse(data);
    assert.equal(record.url,valveUrl(league));
    assert(/^[0-9a-f]{64}$/.test(record.rawSha256) && Number.isFinite(Date.parse(record.fetchedAt)));
    sources['valve'+league]=[path,sha(data)];
    projections.set(league,record);
  }
  const checks=candidates.map(m=>checkMembership(m,projections.get(m.league),registry.inventory));
  const report={format:'bo5-unbound-player-history-v1',registration:'076da1c',series:scope.prior.final,
    developmentOnly:true,newOutcomesRead:false,from:new Date(start*1000).toISOString(),cutoff:scope.prior.cutoff,
    fetchedAt:receipt.fetchedAt,sources,registryAt:registry.observedAt,revisions:registry.revisions,checks,
    controls:rows.filter(m=>scope.controls.includes(m.id)),candidates,
    players:scope.accounts.map(account=>({account,name:scope.prior.players.find(p=>p.account===account).name,
      candidateIds:candidates.filter(m=>m.accounts.includes(account)).map(m=>m.id)}))};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,json,{flag:'wx'});
  console.log(sha(json));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main(...process.argv.slice(2));
