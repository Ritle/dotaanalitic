import assert from 'node:assert/strict';
import {sql} from '../../../../packages/db/dist/index.js';
import {Steam32Schema} from '../../../../packages/contracts/dist/index.js';
import {parseSource} from '../../../../packages/ingestion/dist/index.js';
import {candidate,insertNewMap} from '../../../research/descriptive-vps/feed.mjs';
import {assertDestination,digest} from '../../../research/descriptive-vps/store.mjs';
import {collectAndRelease} from './intake.mjs';

const day=86400000;
export async function activeFives(db){
  const rows=(await sql`SELECT accounts,needs_roles FROM preparation_authority.gap_requests
    ORDER BY needs_roles DESC,accounts`.execute(db)).rows;
  for(const {accounts} of rows){
    assert(accounts.length===5&&new Set(accounts).size===5,'invalid_five');
    for(const id of accounts)Steam32Schema.parse(id);
  }
  return rows;
}

// The index contains participation only. Even valid pro membership never authorizes a result.
async function updateIndex(tx,client,accounts,cutoff){
  const cached=(await sql`SELECT account_id,fetched_at FROM history_gap_index
    WHERE account_id=ANY(${accounts}::bigint[])`.execute(tx)).rows;
  const recent=new Set(cached.filter(x=>x.fetched_at<=cutoff&&x.fetched_at.getTime()>cutoff.getTime()-6*3600000).map(x=>x.account_id));
  const due=accounts.filter(id=>!recent.has(id)).slice(0,50);
  if(!due.length)return 0;
  const {data,source}=await client.getProHistoryIndex(due,cutoff.toISOString());
  const byPlayer=new Map(due.map(id=>[id,[]]));
  for(const r of data.rows){
    const list=byPlayer.get(r.account_id);
    assert(list&&list.length<60&&!list.some(m=>m.match_id===r.match_id),'invalid_participation');
    list.push(r);
  }
  for(const [id,rows] of byPlayer){
    await sql`INSERT INTO history_gap_index(account_id,cutoff_at,fetched_at,source_sha,candidates)
      VALUES(${id},${cutoff},${source.fetchedAt},${source.payloadSha256},${JSON.stringify(rows)}::jsonb)
      ON CONFLICT(account_id) DO UPDATE SET cutoff_at=excluded.cutoff_at,fetched_at=excluded.fetched_at,
        source_sha=excluded.source_sha,candidates=excluded.candidates`.execute(tx);
  }
  return due.length;
}

async function plan(tx,accounts,cutoff){
  const index=(await sql`SELECT account_id,candidates,source_sha,fetched_at FROM history_gap_index
    WHERE account_id=ANY(${accounts}::bigint[]) AND fetched_at<=clock_timestamp()
      AND fetched_at>clock_timestamp()-interval '6 hours' ORDER BY account_id`.execute(tx)).rows;
  const maps=new Map();
  for(const a of index)for(const r of a.candidates){
    if(r.start_time*1000<cutoff.getTime()-30*day||r.start_time*1000>=cutoff.getTime())continue;
    const id=r.match_id;
    const map=maps.get(id)??{id,start:r.start_time,league:r.leagueid,tier:r.tier,players:[]};
    if(r.account_id!==a.account_id||map.start!==r.start_time||map.league!==r.leagueid||map.tier!==r.tier||
       map.players.some(p=>p.slot===r.player_slot||p.account===a.account_id))map.conflict=true;
    map.players.push({account:a.account_id,slot:r.player_slot,indexSha256:a.source_sha,fetchedAt:a.fetched_at.toISOString()});
    maps.set(id,map);
  }
  const eligible=(await sql`SELECT a.match_id,a.exposure_sha256,m.id IS NOT NULL AS present,
    t.retry_at>clock_timestamp() AS deferred FROM descriptive_feed_allowed_maps a
    LEFT JOIN matches m ON m.id=a.match_id LEFT JOIN history_gap_attempts t USING(match_id)
    WHERE a.match_id=ANY(${[...maps.keys()]}::bigint[])`.execute(tx)).rows;
  const pending=[];
  for(const record of eligible){
    const item=maps.get(record.match_id);
    if(!record.present&&!record.deferred&&!item.conflict)pending.push({...item,exposure:record.exposure_sha256});
  }
  const priority=m=>Math.min(...m.players.map(p=>accounts.indexOf(p.account)));
  pending.sort((a,b)=>priority(a)-priority(b)||b.start-a.start||a.id.localeCompare(b.id));
  const candidates=[...maps.values()].sort((a,b)=>priority(a)-priority(b)||b.start-a.start||a.id.localeCompare(b.id));
  return {pending,candidates,summary:{accounts:index.length,accountsWithMaps:index.filter(a=>a.candidates.length).length,
    cappedAccounts:index.filter(a=>a.candidates.length===60).length,found:maps.size,
    awaitingExposure:maps.size-eligible.length,existing:eligible.filter(x=>x.present).length,
    conflicts:[...maps.values()].filter(m=>m.conflict).length,due:pending.length}};
}

function verify(detail,item,leagues,heroes,now){
  const {id}=item;
  const raw=JSON.parse(detail.rawBody);
  assert(raw&&raw.synthetic!==true&&!('_fixture' in raw),'synthetic');
  const {projection}=parseSource(detail,id);
  const bytes=Buffer.from(JSON.stringify({format:'shared-player-map-v1',matchId:id,
    fetchedAt:detail.source.fetchedAt,originalSha256:detail.source.payloadSha256,projection}));
  const p={id,fetchedAt:detail.source.fetchedAt,artifact:digest(bytes)};
  const matching=leagues.data.filter(l=>l.leagueid===item.league);
  assert(matching.length===1&&matching[0].tier===item.tier&&['professional','premium'].includes(item.tier),'league_conflict');
  const data=candidate(p,{sha256:p.artifact,body:bytes},
    {leagues:[{id:item.league}],heroIds:heroes.data.map(h=>h.id)},now);
  assert(data.status==='valid'&&data.match.start_time===item.start&&data.match.leagueid===item.league,'detail_conflict');
  for(const player of item.players){
    assert(data.match.players.some(r=>r.account_id===player.account&&r.player_slot===player.slot),'slot_conflict');
  }
  return {p,data};
}

async function storeAttempt(tx,item,status,evidence){
  await sql`INSERT INTO history_gap_attempts(match_id,status,retry_at,evidence)
    VALUES(${item.id},${status},clock_timestamp()+interval '1 day',${JSON.stringify(evidence)}::jsonb)
    ON CONFLICT(match_id) DO UPDATE SET status=excluded.status,checked_at=clock_timestamp(),
      retry_at=excluded.retry_at,evidence=excluded.evidence`.execute(tx);
}

async function retrieve(tx,client,pending,summary){
  const leagues=await client.getLeagues(),heroes=await client.getHeroes();
  const results=[];
  for(const item of pending.slice(0,3)){
    const evidence={index:item.players,exposureSha256:item.exposure,league:item.league,
      leagues:leagues.source,heroes:heroes.source};
    let detail;
    try{detail=await client.getMatchSource(item.id);}
    catch(e){
      await storeAttempt(tx,item,'deferred',{...evidence,reason:'detail_unavailable'});
      summary.deferred++;break;
    }
    evidence.detail=detail.source;
    try{
      results.push({item,evidence,...verify(detail,item,leagues,heroes,new Date().toISOString())});
    }catch{
      await storeAttempt(tx,item,'invalid',evidence);
      summary.invalid++;
    }
  }
  // Serialize only the short insert phase with the registry and manual importers.
  if(!results.length)return;
  await sql`SELECT pg_advisory_xact_lock(20635,743)`.execute(tx);
  for(const {item,evidence,p,data} of results){
    const [allowed]=(await sql`SELECT exposure_sha256 FROM descriptive_feed_allowed_maps
      WHERE match_id=${item.id}`.execute(tx)).rows;
    assert(allowed?.exposure_sha256===item.exposure,'exposure_changed');
    if((await sql`SELECT id FROM matches WHERE id=${item.id}`.execute(tx)).rows.length){
      summary.existing++;continue;
    }
    await insertNewMap(tx,p,data);
    await storeAttempt(tx,item,'imported',evidence);
    summary.imported++;
  }
}

export async function fill(db,fives,client,{collectUnreleased=false}={}){
  assert.equal(typeof collectUnreleased,'boolean','invalid_intake_option');
  await assertDestination(db);
  return db.transaction().execute(async tx=>{
    await sql`SET LOCAL lock_timeout='4s'`.execute(tx);
    const [state]=(await sql`SELECT pg_try_advisory_xact_lock(20635,744) AS held,
      date_trunc('milliseconds',clock_timestamp()) AS cutoff`.execute(tx)).rows;
    if(!state.held)return {status:'busy'};
    const accounts=[...new Set(fives.flatMap(x=>x.accounts))];
    if(!accounts.length&&!collectUnreleased)return {status:'idle'};
    const scanned=await updateIndex(tx,client,accounts,state.cutoff);
    const {pending,candidates,summary}=await plan(tx,accounts,state.cutoff);
    Object.assign(summary,{status:'completed',fives:fives.length,scanned,imported:0,invalid:0,deferred:0});
    if(collectUnreleased)await collectAndRelease(tx,candidates,client,summary,verify);
    else if(pending.length)await retrieve(tx,client,pending,summary);
    summary.requests=client.requestsUsed;
    await sql`INSERT INTO history_gap_cycles(summary) VALUES(${JSON.stringify(summary)}::jsonb)`.execute(tx);
    return summary;
  });
}
