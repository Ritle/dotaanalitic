import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget,retryAfterMilliseconds} from '../../packages/ingestion/dist/index.js';
import {evaluateRollingStudy} from './bo3-rolling-development.mjs';

const studySha = 'c4db0ad833213b65e3c8c4b5d8e16e78628b54091e2387c7750ba600b2afbf02';
const account = '218231587';
const firstCutoff = Date.parse('2026-05-13T09:55:59Z') / 1000;
const from = Date.parse('2024-01-01T00:00:00Z') / 1000;
const editions = ['19696','19719','19785'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function readPinned([path,digest]) {
  const bytes=await readFile(path);
  assert.equal(sha(bytes),digest,path);
  return JSON.parse(bytes);
}
const query = `SELECT m.match_id::text, m.series_id::text, m.start_time, m.duration, m.leagueid::text,
  l.name AS league, l.tier, m.lobby_type, m.radiant_team_id::text, m.dire_team_id::text,
  m.radiant_win IS NOT NULL AS result_present,
  (SELECT json_agg(json_build_object('slot',p.player_slot,'account',p.account_id::text) ORDER BY p.player_slot)
   FROM player_matches p WHERE p.match_id=m.match_id) AS players
FROM player_matches a JOIN matches m ON m.match_id=a.match_id JOIN leagues l ON l.leagueid=m.leagueid
WHERE a.account_id=${account} AND l.tier IN ('professional','premium') AND m.lobby_type=1
  AND m.start_time>=${from} AND m.duration>0 AND m.start_time+m.duration<${firstCutoff}
  AND m.radiant_win IS NOT NULL AND m.leagueid NOT IN (${editions.join(',')})
ORDER BY m.start_time DESC,m.match_id DESC LIMIT 10`;
const endpoint = 'https://api.opendota.com/api/explorer?' + new URLSearchParams({sql:query});

async function capture() {
  assert(process.env.DATABASE_URL);
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const budget = new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET || 45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET || 2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET || 45000)});
    await budget.beforeRequest();
    const headers = {Accept:'application/json'};
    if (process.env.OPENDOTA_API_KEY) headers.Authorization = 'Bearer '+process.env.OPENDOTA_API_KEY;
    const r = await fetch(endpoint,{headers,redirect:'error',signal:AbortSignal.timeout(45000)});
    const remaining = period => {
      const value = r.headers.get('x-rate-limit-remaining-'+period);
      return value !== null && /^\d+$/.test(value) ? Number(value) : null;
    };
    await budget.observe(r.status,retryAfterMilliseconds(r.headers.get('retry-after'),Date.now()),
      {minute:remaining('minute'),day:remaining('day'),month:remaining('month')});
    assert.equal(r.status,200,'OpenDota HTTP '+r.status);
    const body = await r.text();
    const receipt = {format:'bo3-prior-map-witnesses-v1',endpoint,query,fetchedAt:new Date().toISOString(),sha256:sha(body),body};
    readWitnesses(receipt);
    return receipt;
  } finally {await db.destroy();}
}

const positiveId = v => typeof v === 'string' && /^[1-9]\d*$/.test(v);
export function validWitness(m, accountId, cutoff) {
  const slots = [0,1,2,3,4,128,129,130,131,132];
  return positiveId(m.match_id) && positiveId(m.series_id) && positiveId(m.leagueid) &&
    !editions.includes(m.leagueid) && ['professional','premium'].includes(m.tier) &&
    m.lobby_type === 1 && m.result_present === true &&
    positiveId(m.radiant_team_id) && positiveId(m.dire_team_id) && m.radiant_team_id !== m.dire_team_id &&
    Number.isSafeInteger(m.start_time) && m.start_time >= from && Number.isSafeInteger(m.duration) &&
    m.duration > 0 && m.start_time+m.duration < cutoff &&
    Array.isArray(m.players) && m.players.length === 10 &&
    slots.every(slot => m.players.some(p => p.slot === slot)) &&
    m.players.every(p => positiveId(p.account) && BigInt(p.account) < 4294967295n) &&
    new Set(m.players.map(p => p.account)).size === 10 && m.players.some(p => p.account === accountId);
}
function readWitnesses(receipt) {
  assert.equal(receipt.format,'bo3-prior-map-witnesses-v1');
  assert.equal(receipt.query,query);
  assert.equal(receipt.endpoint,endpoint);
  assert.equal(sha(receipt.body),receipt.sha256);
  assert(Number.isFinite(Date.parse(receipt.fetchedAt)));
  const data = JSON.parse(receipt.body);
  assert.equal(data.err,null);
  assert(Array.isArray(data.rows) && data.rows.length<=10 && data.rows.length===data.rowCount);
  assert.equal(new Set(data.rows.map(m=>m.match_id)).size,data.rows.length);
  return data.rows.filter(m => validWitness(m,account,firstCutoff));
}

export function missingPlayers(target,maps) {
  const ids = new Set(), counts = new Map();
  for (const m of maps) {
    assert(!ids.has(m.matchId) && !target.mapIds.includes(m.matchId) && m.seriesKey!==target.seriesKey);
    ids.add(m.matchId);
    assert(m.isPro===true && BigInt(m.startedAtUs)<BigInt(m.completedAtUs) && BigInt(m.completedAtUs)<BigInt(target.cutoffAtUs));
    const members = [...m.teamA,...m.teamB];
    assert.equal(new Set(members.map(p=>p.playerId)).size,10);
    for(const p of members) {
      const key=p.playerId+'/'+p.accountId;
      counts.set(key,(counts.get(key)??0)+1);
    }
  }
  return [...target.teamA,...target.teamB].map(p=>({...p,maps:counts.get(p.playerId+'/'+p.accountId)??0})).filter(p=>p.maps<5);
}

async function report(receipt) {
  assert.equal(receipt.sha256,'2417405a7c4c9e267b7a977c904aaaa85644461610b81a03f0323cb5a712cfb7','source revision');
  const witnesses=readWitnesses(receipt), rows=[];
  const fetchedUs=BigInt(Date.parse(receipt.fetchedAt))*1000n;
  const study=await evaluateRollingStudy(({row,target,maps,conditional,documented})=>{
    if (!row.documented.reasons.includes('INSUFFICIENT_PLAYER_HISTORY')) return;
    const tournamentMaps=updates=>updates.flatMap(u=>u.group.maps);
    const strictMaps=[...maps,...tournamentMaps(documented)];
    const gaps=missingPlayers(target,strictMaps);
    assert.deepEqual(gaps.map(p=>p.accountId),[account]);
    assert.equal(gaps[0].maps,row.documented.minimumPlayerMaps);
    const prior=tournamentMaps(conditional).filter(m=>[...m.teamA,...m.teamB].some(
      p=>p.accountId===account && p.playerId===gaps[0].playerId));
    const known=new Set([...strictMaps,...prior].map(m=>m.matchId));
    const fresh=witnesses.filter(m=>!known.has(m.match_id) && !target.mapIds.includes(m.match_id) &&
      'opendota:'+m.series_id!==target.seriesKey);
    rows.push({edition:row.edition,seriesId:row.seriesId,firstMap:target.targetMatchId,cutoffAtUs:target.cutoffAtUs,
      gaps,priorTournamentMaps:prior.length,sourceWitnesses:fresh.map(m=>m.match_id),
      observedBeforeCutoff:fetchedUs<BigInt(target.cutoffAtUs)?fresh.length:0});
  });
  assert.equal(sha(JSON.stringify(study,null,2)+'\n'),studySha,'frozen development replay');
  rows.sort((a,b)=>BigInt(a.cutoffAtUs)<BigInt(b.cutoffAtUs)?-1:1);
  assert.equal(rows.length,10);
  assert.equal(BigInt(rows[0].cutoffAtUs),BigInt(firstCutoff)*1000000n);
  assert(rows.every(r=>r.edition==='19696'));
  const inventory=await readPinned(study.inputs.expanded);
  const inventoryIds=new Set(inventory.source.candidates.map(m=>m.matchId));
  assert(witnesses.every(m=>!inventoryIds.has(m.match_id)));
  const accounts=new Set(witnesses.flatMap(m=>m.players.map(p=>p.account)));
  const missingBindings=[...accounts].filter(id=>{
    const links=inventory.source.identities.filter(i=>i.externalAccountId===id && i.provider==='opendota');
    return !links.length || links.some(i=>i.status!=='verified') || new Set(links.map(i=>i.playerId)).size!==1;
  }).sort();
  const registry=await readPinned(['docs/evidence/s3-09-wallachia-account-gaps.json','01dc76398591a6a760b5574270c90b976c164f15a433757fbed17d3430055640']);
  const valve=await readPinned(['docs/evidence/s3-09-wallachia-valve-account-gaps.json','8bdaee1ed166dcd637737461c71d00d37869655ed6cc6f11e4a4000b05870849']);
  const bindingEvidence=missingBindings.map(id=>{
    const registration=registry.gaps.find(p=>p.account===id && p.registryRows===1 && p.steamIdMatches);
    const second=valve.find(s=>s.httpStatus===200 && s.rows.some(p=>p.account===id));
    return {account:id,archivedAlias:registration?.alias??null,openDotaEvidence:registration?registry.payloadSha256:null,
      valveEvidence:second?.payloadSha256??null,maps:witnesses.filter(m=>m.players.some(p=>p.account===id)).length};
  });
  for(const row of rows){
    const first=inventory.source.candidates.find(m=>m.matchId===row.firstMap);
    const meta=inventory.metadata.find(m=>m.matchId===row.firstMap);
    const player=first.receiptPlayers.find(p=>p.sourceAccountId===account);
    row.providerTeamId=player.playerSlot<5?meta.radiantProviderTeamId:meta.direProviderTeamId;
  }
  return {format:'bo3-player-history-shortfalls-v1',purpose:'development_coverage_only',deployable:false,
    studySha, sourcePayloadSha256:receipt.sha256,sourceFetchedAt:receipt.fetchedAt,sourceRows:JSON.parse(receipt.body).rows.length,
    distinctAccounts:accounts.size,missingInventoryBindings:bindingEvidence,
    qualifiedMaps:witnesses.map(m=>({matchId:m.match_id,seriesId:m.series_id,leagueId:m.leagueid,league:m.league,
      completedAt:new Date((m.start_time+m.duration)*1000).toISOString()})), rows};
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  const [mode,source,out]=process.argv.slice(2);
  assert(source && (mode==='capture'&&!out || mode==='replay'&&out),'capture <new receipt> | replay <receipt> <new report>');
  const result=mode==='capture'?await capture():await report(await readPinned([source,
    'bec7c63e30807fc168b678247aafc4255bdb591a2908a3adedde93991da21f62']));
  await writeFile(out??source,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(mode==='capture'?{received:JSON.parse(result.body).rows.length}:{series:result.rows.length,witnesses:result.qualifiedMaps.length});
}
