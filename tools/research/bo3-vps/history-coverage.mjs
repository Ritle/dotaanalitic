import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readSnapshot} from '../research-inputs.mjs';
import {readSharedExposure} from '../shared-exposure.mjs';
import {createDatabase} from '../../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../../packages/ingestion/dist/index.js';
import {requestExplorer} from '../clock-source-http.mjs';
import {loadMonitorHistory} from '../bo3-monitor-input.mjs';
import {archiveMaps} from './accounts.mjs';
import {indexMaps} from './account-evidence.mjs';

const sha=s=>createHash('sha256').update(s).digest('hex');
const id=s=>typeof s==='string' && /^[1-9]\d{0,18}$/.test(s) && BigInt(s)<=9223372036854775807n;
const steam=s=>id(s) && BigInt(s)<=4294967295n;
const slots=new Set([0,1,2,3,4,128,129,130,131,132]);

// A review choice identifies a search account only. Never write an owner binding here.
export function roster(report,rows,choices) {
  assert(id(report.page) && Date.parse(report.cutoff)<=Date.now() && report.teams.length===rows.length);
  const players=[],used=new Set();
  const teams=new Set();
  for(const t of report.teams) {
    assert(id(t.stage) && id(t.team) && /^[a-f0-9]{64}$/.test(t.rosterSha));
    const key=t.stage+'/'+t.team;
    assert(!teams.has(key));teams.add(key);
    const row=rows.find(r=>r.team===t.team && r.stage===t.stage);
    assert(row && row.page===report.page && row.rosterSha===t.rosterSha && row.name===t.name &&
      Date.parse(row.cutoff)===Date.parse(report.cutoff) && row.review.length===5);
    assert.deepEqual(row.review.filter(p=>p.anchor).map(p=>p.anchor).sort(),[...t.anchors].sort());
    assert.deepEqual(row.review.filter(p=>!p.anchor).map(p=>p.id).sort(),t.players.map(p=>p.id).sort());
    for(const p of row.review) {
      assert(id(p.id) && p.blocked===false && (p.anchor===null || steam(p.anchor)));
      const q=t.players.find(x=>x.id===p.id);
      if(!p.anchor)assert(q && q.name===p.name && q.blocked===false && ['unknown','review','ambiguous'].includes(q.status));
      let account=p.anchor,source='bound';
      if(Object.hasOwn(choices,p.id)) {
        assert(!account);
        used.add(p.id);account=choices[p.id];source='owner';
      } else if(!account) {
        assert(q.status==='review' && q.candidates.length===1,'unresolved account');
        account=q.candidates[0].account;source='candidate';
      }
      assert(steam(account));
      players.push({team:t.name,name:p.name,player:p.id,account,source});
    }
  }
  assert.equal(used.size,Object.keys(choices).length);
  for(const k of ['account','player'])assert.equal(new Set(players.map(p=>p[k])).size,players.length);
  return players;
}

export function queryFor(accounts,cutoff) {
  const end=Date.parse(cutoff)/1000;
  assert(Number.isFinite(end) && end>0 && end<=Date.now()/1000);
  assert(accounts.length>0 && accounts.length<=5 && accounts.every(steam) && new Set(accounts).size===accounts.length);
  // One aggregate per requested account, including an explicit empty array. No result or duration in the response.
  return `SELECT a.id::text AS account,ARRAY(
    SELECT json_build_array(m.match_id::text,m.leagueid::text,l.name,l.tier,m.start_time,m.series_id::text,p.player_slot)
    FROM player_matches p JOIN matches m ON m.match_id=p.match_id LEFT JOIN leagues l ON l.leagueid=m.leagueid
    WHERE p.account_id=a.id AND m.leagueid>0 AND m.lobby_type=1 AND m.duration>0
    AND m.radiant_win IS NOT NULL AND m.start_time+m.duration<${end}
    AND p.player_slot IN (0,1,2,3,4,128,129,130,131,132) ORDER BY m.match_id
  ) AS games FROM (VALUES ${accounts.map(x=>'('+x+'::bigint)').join(',')}) a(id)`;
}

export function parseReceipt(receipt,accounts,cutoff) {
  assert.equal(receipt.query,queryFor(accounts,cutoff));
  assert.equal(sha(receipt.body),receipt.sha256);
  assert(Date.parse(receipt.fetchedAt)>=Date.parse(cutoff) && Date.parse(receipt.fetchedAt)<=Date.now());
  const {rows,rowCount,err}=JSON.parse(receipt.body);
  assert(err===null && rowCount===accounts.length);
  assert.deepEqual(rows.map(r=>r.account).sort(),[...accounts].sort());
  return rows.flatMap(({account,games})=>{
    assert(Array.isArray(games));
    const seen=new Set();
    return games.map(fields=>{
      assert(Array.isArray(fields)&&fields.length===7);
      const [map,league,name,tier,start,series,slot]=fields;
      assert(id(map)&&id(league)&&!seen.has(map)&&slots.has(slot));
      assert(Number.isSafeInteger(start)&&start>0&&start*1000<Date.parse(cutoff));
      assert([name,tier].every(x=>x===null||typeof x==='string') && (series===null||series==='0'||id(series)));
      seen.add(map);
      return {map,league,name,tier,start,series:series==='0'?null:series,account,slot};
    });
  });
}

async function collect(dir,players,cutoff,live) {
  const db=live?createDatabase(process.env.DATABASE_URL):null;
  const budget=db && new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET||45),
    daily:Number(process.env.OPENDOTA_DAILY_BUDGET||2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET||45000)});
  const observations=[],sources=[];
  try {
    await mkdir(dir,{recursive:true});
    for(let i=0;i<players.length;i+=5) {
      const accounts=players.slice(i,i+5).map(p=>p.account);
      const query=queryFor(accounts,cutoff),file=join(dir,sha(query)+'.json');
      let receipt,fresh=false;
      try {receipt=JSON.parse(await readFile(file));}
      catch(e) {
        if(e.code!=='ENOENT'||!budget)throw e;
        receipt=await requestExplorer(query,budget);fresh=true;
      }
      const games=parseReceipt(receipt,accounts,cutoff);
      if(fresh)await writeFile(file,JSON.stringify(receipt),{flag:'wx'});
      sources.push({accounts,querySha:sha(query),sha256:receipt.sha256,fetchedAt:receipt.fetchedAt});
      observations.push(...games);
      console.log(fresh?'downloaded':'cached',i+accounts.length,games.length);
    }
    return {observations,sources};
  } finally {await db?.destroy();}
}
// Query only map metadata, receipt existence and the identity at each slot.
async function localSnapshot(ids) {
  return readSnapshot(process.env.DATABASE_URL,async client=>{
    const {rows:[{at}]}=await client.query('SELECT now() AS at');
    const {rows}=await client.query(`SELECT m.id::text AS map,l.opendota_league_id::text AS league,
        (extract(epoch from m.started_at))::float8 AS start,m.is_pro AS pro,
        m.detail_status='complete' AND m.ingest_state='accepted' AS complete,
        json_agg(json_build_array(p.player_slot,p.source_account_id::text,a.opendota_account_id::text)) AS players
      FROM matches m LEFT JOIN leagues l ON l.id=m.league_id
      LEFT JOIN match_players p ON p.match_id=m.id LEFT JOIN players a ON a.id=p.player_id
      WHERE m.id=ANY($1::bigint[]) GROUP BY m.id,l.opendota_league_id`,[ids]);
    const receipts=await client.query(`SELECT DISTINCT provider_match_id AS map FROM provider_ingest_receipts
      WHERE provider='opendota' AND provider_match_id=ANY($1::text[])`,[ids]);
    return {checkedAt:at.toISOString(),local:new Map(rows.map(m=>[m.map,m])),
      received:new Set(receipts.rows.map(r=>r.map))};
  },{connectionTimeoutMillis:5000,statement_timeout:30000});
}

export function classify(observations,{local,received},archiveIndex) {
  const games=new Map();
  for(const {map,league,name,tier,start,series,account,slot} of observations) {
    const meta={map,league,name,tier,start,series};
    if(!games.has(map))games.set(map,{meta,players:[]});
    const game=games.get(map);
    assert.deepEqual(game.meta,meta,'inconsistent source rows');
    assert(!game.players.some(p=>p.account===account||p.slot===slot),'duplicate map slot or account');
    game.players.push({account,slot});
  }
  const archived=new Set(),byPlayer=new Map();
  for(const [account,rows] of archiveIndex) {
    byPlayer.set(account,new Set(rows.map(r=>r.match)));
    for(const r of rows)archived.add(r.match);
  }
  return [...games.values()].map(({meta,players})=>{
    const {map,league,name,tier,start}=meta,db=local.get(map);
    const dbStatus=!db?(received.has(map)?'receipt_only':'absent'):
      db.league!==league||db.start!==start?'metadata_mismatch':
      db.pro!==true||!db.complete?'incomplete':'present';
    const links=players.map(({account,slot})=>{
      const row=db?.players.find(([s])=>s===slot);
      const linked=!!row && (row[1]===null || row[1]===account) && row[2]===account;
      return {account,slot,linked,sourceSlot:row?row[1]===account:null,archive:byPlayer.get(account)?.has(map)??false};
    });
    const inArchive=archived.has(map);
    const action=dbStatus==='absent'?(inArchive?'check_archive':'check_source'):
      dbStatus==='present'?(links.every(p=>p.linked)?'covered':'check_links'):'check_local';
    const show=['20406','20667','20176'].includes(league)||/streamer|стример|media eleague|show ?match|all[ -]?star/i.test(name??'');
    const category=!name||!['professional','premium'].includes(tier)?'unclassified':show?'separate':'standard';
    return {...meta,category,show,dbStatus,inArchive,action,players:links};
  }).sort((a,b)=>b.start-a.start||a.map.localeCompare(b.map));
}

// Look up only index entries, not protocol bodies or outcomes. A pointer
// must still pass SharedPlayerMapRegistry replay before any import.
export async function readIndex(url) {
  return readSnapshot(url,readIndexSnapshot,{connectionTimeoutMillis:5000,statement_timeout:30000});
}

export async function readIndexSnapshot(client) {
  const prefix='player-map-v1/',size=prefix.length+19+1+24+1+64;
  const {rows}=await client.query(`SELECT DISTINCT body FROM public.research_artifacts
    WHERE octet_length(body)=$1 AND substring(body FROM 1 FOR $2)=convert_to($3,'UTF8')`,
    [size,prefix.length,prefix]);
  const maps=new Set();
  for(const {body} of rows) {
    const match=/^player-map-v1\/(\d{19})\/(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\/[a-f0-9]{64}$/.exec(body.toString('utf8'));
    assert(match && Number.isFinite(Date.parse(match[2])));
    maps.add(BigInt(match[1]).toString());
  }
  const ids=[...maps].sort();
  const {inventory,revisions,observedAt}=await readSharedExposure(client);
  assert(revisions.length>0);
  return {checkedAt:observedAt,ids,sha256:sha(JSON.stringify(ids)),inventory,revisions};
}

async function coverage(report,players,observations,sources,dir) {
  const frame=await loadMonitorHistory(process.env);
  assert.equal(frame.digest,report.r2);
  assert(Date.parse(frame.frozenAt)<Date.parse(report.cutoff));
  const extra=await archiveMaps();
  assert(BigInt(extra.snapshotAtUs)<BigInt(Date.parse(report.cutoff))*1000n);
  const {index,count}=indexMaps([...frame.history,...extra.maps],report.cutoff);
  assert.equal(count,report.maps);
  const snapshot=await localSnapshot([...new Set(observations.map(o=>o.map))]);
  const games=classify(observations,snapshot,index);
  const {ids,inventory,...registry}=await readIndex(process.env.RESEARCH_DATABASE_URL);
  const pointers=new Set(ids),maps=new Set(inventory.mapIds),series=new Set(inventory.openDotaSeriesIds);
  for(const game of games) {
    game.sharedPointer=pointers.has(game.map);
    game.mapListed=maps.has(game.map);
    game.seriesListed=series.has(game.series);
    if(game.action==='check_source' && game.sharedPointer)game.action='check_registry';
  }
  const result={format:'bo3-account-coverage-v1',purpose:'review_only',page:report.page,
    registry:{...registry,count:ids.length},
    cutoff:report.cutoff,checkedAt:snapshot.checkedAt,r2:report.r2,archiveSha:report.archiveSha,
    archiveSize:count,players,sources,games};
  const bytes=JSON.stringify(result);
  const file=join(dir,'coverage-'+sha(bytes).slice(0,16)+'.json');
  await writeFile(file,bytes,{flag:'wx'});
  console.log(file,players.length,observations.length,games.length,sha(bytes));
}

async function main() {
  const [file,review,decisions,dir,flag,...extra]=process.argv.slice(2);
  assert(dir && (!flag || flag==='--collect') && !extra.length);
  const report=JSON.parse(await readFile(file));
  const hex=(await readFile(review,'utf8')).trim();
  assert(/^(?:[a-f0-9]{2})+$/i.test(hex));
  const rows=JSON.parse(Buffer.from(hex,'hex'));
  const choices=JSON.parse(await readFile(decisions));
  assert.equal(choices.page,report.page);
  const players=roster(report,rows,choices.accounts);
  assert(players.length>0 && players.length<=50);
  const {observations,sources}=await collect(dir,players,report.cutoff,flag==='--collect');
  await coverage(report,players,observations,sources,dir);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  main().catch(e=>{
    const http=e.message?.match(/^OpenDota HTTP \d{3}/)?.[0];
    console.error('Проверка истории остановлена.',e.code??http??'audit_failed',
      e.retryAfterMs?'Повтор через '+Math.ceil(e.retryAfterMs/1000)+' с.':'',
      e.stack?.split('\n').find(s=>s.includes('history-coverage.mjs:'))?.trim());
    process.exitCode=1;
  });
