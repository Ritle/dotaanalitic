import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {resolveRoster} from './bo3-fresh-paired-replay.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';

const replayPin=['.tools/s3-09-bo5-reconciled-replay.json','3b418366f489cce03d9df219a3028616fc8a6a66e7ab2cba175b44a27b98bc8e'];
const targets=['1056186','1093773'];
const numberId=value=>typeof value==='string' && /^[1-9]\d*$/.test(value);
const slots=[0,1,2,3,4,128,129,130,131,132];

export function queryFor(players,warmup) {
  assert(Number.isSafeInteger(warmup) && warmup>0);
  assert(players.length>0 && players.every(p=>numberId(p.account) && Number.isSafeInteger(p.cutoff) && p.cutoff>warmup));
  const values=players.map(p=>'('+p.account+'::bigint,'+p.cutoff+'::bigint)').join(',');
  // Read clocks, completeness flags and slots, without projecting the result of any map.
  return `WITH scope(account,cutoff) AS (VALUES ${values}), selected AS (
    SELECT DISTINCT m.leagueid,m.series_id
    FROM scope s JOIN player_matches p ON p.account_id=s.account JOIN matches m ON m.match_id=p.match_id
    JOIN leagues l ON l.leagueid=m.leagueid
    WHERE m.start_time>=${warmup} AND m.duration>0 AND m.start_time+m.duration<s.cutoff
      AND m.series_id>0 AND m.lobby_type=1 AND l.tier IN ('professional','premium')
      AND m.radiant_win IS NOT NULL
  )
  SELECT m.match_id::text AS id,m.leagueid::text AS league,m.series_id::text AS series,
    m.start_time,m.duration,m.series_type,m.radiant_team_id::text AS radiant,m.dire_team_id::text AS dire,
    m.lobby_type,l.tier,m.radiant_win IS NOT NULL AS result_recorded,
    (SELECT json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot)
      FROM player_matches p WHERE p.match_id=m.match_id) AS players,
    count(*) OVER()::int AS total
    FROM selected s JOIN matches m USING(leagueid,series_id) JOIN leagues l ON l.leagueid=m.leagueid
    ORDER BY m.match_id LIMIT 2999`;
}

function accounts(row) {
  if(!Array.isArray(row.players) || row.players.length!==10 ||
      row.players.some(([slot,id],i)=>slot!==slots[i] || !numberId(id) || Number(id)>=4294967295)) return [];
  const ids=row.players.map(([,id])=>id);
  return new Set(ids).size===10?ids:[];
}

export function screenSeries(maps,cutoff,warmup,excluded,numericIdentity) {
  assert(maps.length>0);
  const reasons=new Set();
  const bounds=new Map([[0,[1,1]],[1,[2,3]],[2,[3,5]],[3,[2,2]]]);
  const first=maps[0], range=bounds.get(first.series_type);
  if(!numberId(first.league) || !numberId(first.series) || !range || maps.length<range[0] || maps.length>range[1] ||
      new Set(maps.map(m=>m.id)).size!==maps.length || maps.some(m=>!numberId(m.id) ||
        m.league!==first.league || m.series!==first.series || m.series_type!==first.series_type))
    reasons.add('FORMAT_OR_MEMBERSHIP_INCOMPLETE');
  if(maps.some(m=>excluded.has(m.id) || excluded.has('opendota:'+m.series))) reasons.add('EXCLUDED_SERIES_OR_MAP');
  const pair=m=>[m.radiant,m.dire].sort().join('/');
  if(maps.some(m=>!numberId(m.radiant) || !numberId(m.dire) || m.radiant===m.dire || pair(m)!==pair(first) ||
    m.lobby_type!==1 || !['professional','premium'].includes(m.tier) || m.result_recorded!==true)) reasons.add('UNVERIFIED_PRO_METADATA');
  const ordered=maps.toSorted((a,b)=>a.start_time-b.start_time);
  if(ordered.some((m,i)=>!Number.isSafeInteger(m.start_time) || !Number.isSafeInteger(m.duration) || m.duration<=0 ||
      m.start_time<warmup || m.start_time+m.duration>=cutoff ||
      (i>0 && ordered[i-1].start_time+ordered[i-1].duration>m.start_time))) reasons.add('OUTSIDE_WINDOW_OR_OVERLAP');
  if(maps.some(m=>new Set(accounts(m).map(numericIdentity).filter(Boolean)).size!==10)) reasons.add('UNVERIFIED_LINEUP');
  return [...reasons].sort();
}

async function run(mode,sourcePath,out) {
  const replay=await pinned(...replayPin);
  const {inventory,receipt,outcomes}=Object.fromEntries(await Promise.all(['inventory','receipt','outcomes']
    .map(async key=>[key,await pinned(...replay.inputs[key])])));
  const firstById=new Map(JSON.parse(receipt.body).rows.map(r=>[r.id,r]));
  const {history}=prepareReleaseHistory(inventory);
  const byId=new Map(history.maps.map(m=>[m.matchId,[...m.teamA,...m.teamB].map(p=>p.accountId)]));
  const extras=JSON.parse(outcomes.body).rows;
  verifyPage(outcomes,sourceQuery('outcomes',extras.map(r=>r.id).sort()));
  for(const map of extras) {
    assert(!byId.has(map.id));
    byId.set(map.id,accounts(map));
  }
  const warmup=Date.parse(replay.warmup)/1000, minimum=replay.minimumRequired;
  const targetRows=targets.map(id=>{
    const t=replay.rows.find(r=>r.id===id), opening=firstById.get(t.firstMap);
    assert(t.probability===null && opening.series===id && accounts(opening).length===10);
    const used=[...t.priorMapIds,...t.addedMapIds].map(id=>byId.get(id));
    const players=opening.players.map(([slot,account])=>({slot,account,
      team:slot<128?opening.radiant:opening.dire,maps:used.filter(ids=>ids.includes(account)).length}));
    assert.equal(Math.min(...players.map(p=>p.maps)),t.minimum);
    return {id,edition:t.edition,start:t.start,cutoff:Date.parse(t.start)/1000,players,
      used:new Set([...t.priorMapIds,...t.addedMapIds])};
  });
  const scope=targetRows.flatMap(r=>r.players.filter(p=>p.maps<minimum).map(p=>({account:p.account,cutoff:r.cutoff})));
  assert.equal(scope.length,5);
  const query=queryFor(scope,warmup);
  if(mode==='capture') {
    assert(!out);
    const db=createDatabase(process.env.DATABASE_URL);
    try {
      const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
        daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
      const metadata=await requestExplorer(query,budget);
      const response=verifyPage(metadata,query);
      assert(response.every(r=>r.total===response.length));
      const numbers=[...new Set(scope.map(p=>p.account))];
      const names=await sql`SELECT opendota_account_id::text AS account,nickname FROM players
        WHERE opendota_account_id=ANY(${numbers}::bigint[]) ORDER BY opendota_account_id`.execute(db);
      await writeFile(sourcePath,JSON.stringify({metadata,names:names.rows})+'\n',{flag:'wx'});
    } finally {await db.destroy();}
    return;
  }
  assert.equal(mode,'review');
  const bytes=await readFile(sourcePath), source=JSON.parse(bytes);
  const response=verifyPage(source.metadata,query);
  assert(response.every(r=>r.total===response.length));
  const names=new Map(source.names.map(r=>[r.account,r.nickname]));
  const groups=Map.groupBy(response,m=>m.league+'/'+m.series);
  const numeric=resolveRoster(inventory.source.identities);
  const proof=new Set(inventory.source.identities.filter(i=>i.provider==='opendota' && i.status==='verified' && i.evidenceRef)
    .map(i=>i.externalAccountId));
  const identity=id=>{
    const key=numeric(id)?.playerId;
    return proof.has(id) && /^[1-9]\d*$/.test(key??'')?key:null;
  };
  const excluded=new Set([...replay.excludedIds,...replay.excludedSeries]);
  const meetings=targetRows.map(({used,...t})=>{
    const accountsInScope=new Set(t.players.filter(p=>p.maps<minimum).map(p=>p.account));
    const considered=[];
    for(const [group,maps] of groups) {
      const candidates=maps.filter(m=>!used.has(m.id) && m.start_time+m.duration<t.cutoff &&
        (m.players??[]).some(([,id])=>accountsInScope.has(id)));
      if(!candidates.length) continue;
      const reasons=screenSeries(maps,t.cutoff,warmup,excluded,identity);
      considered.push({group,reasons,membership:maps.map(m=>m.id),maps:candidates.map(m=>({id:m.id,
        accounts:(m.players??[]).map(([,id])=>id).filter(id=>accountsInScope.has(id)),
        startedAt:new Date(m.start_time*1000).toISOString(),endedAt:new Date((m.start_time+m.duration)*1000).toISOString()}))});
    }
    const players=t.players.map(p=>{
      const discovered=considered.flatMap(g=>g.maps.filter(m=>m.accounts.includes(p.account)));
      const pass=considered.filter(g=>!g.reasons.length).flatMap(g=>g.maps.filter(m=>m.accounts.includes(p.account)));
      return {...p,nickname:names.get(p.account)??null,shortage:Math.max(0,minimum-p.maps),
        additionalDiscovered:discovered.length,candidatesPassingMetadata:pass.map(m=>m.id),
        couldReachMinimum:p.maps+pass.length>=minimum};
    });
    return {...t,players,groups:considered};
  });
  const output={format:'bo5-history-shortfall-v1',purpose:'development_coverage_only',registration:'d7e76c3',
    independent:false,deployable:false,newOutcomesRead:false,minimum,warmup:replay.warmup,
    inputs:{replay:replayPin,...Object.fromEntries(['inventory','receipt','outcomes'].map(k=>[k,replay.inputs[k]])),
      metadata:[sourcePath,sha(bytes)]},sourceRows:response.length,meetings};
  const json=JSON.stringify(output,null,2)+'\n';
  await writeFile(out,json,{flag:'wx'});
  console.log(sha(json));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,sourcePath,out,...extra]=process.argv.slice(2);
  assert(sourcePath && !extra.length);
  await run(mode,sourcePath,out);
}
