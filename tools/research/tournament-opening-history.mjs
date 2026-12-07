import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {requestExplorer} from './clock-source-http.mjs';
import {pinned, sha} from './research-inputs.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';
import {eligibleGroups,screenRoster} from './review-bo3-dpc-history.mjs';
import {frozenExposures} from './bo3-independent-capacity.mjs';
import {resolveIdentity} from '../../packages/db/dist/index.js';
import {compareStockholmArchive} from './stockholm-legacy-witnesses.mjs';

const panelPin = ['.tools/s309-bo3-independent-capacity-20261207-r1.json','7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110'];
const calendar2020 = ['11517','12245','12436','12548'];
export const epic = {league:'12548', played:53, selected:51, format:'epic-2020-opening-history-v1',
  omittedLeagues:calendar2020,
  schedulePin:['.tools/pc2-capacity-2020.json','a8868fc105d27d6575e97b55c3f20ff19d609bd2171b033dac01795d2c6dde47']};
export const singapore = {league:'12906', played:17, selected:16, format:'singapore-2021-opening-history-v1',
  includeUnscreened:true,
  omittedLeagues:[...calendar2020,'12906','12964','13228','13404','13503','13256'],
  schedulePin:['.tools/pc2-capacity-2021.json','2b7ac346f16ae345a89c4cdeeb6ad16cdc2ca141f62522ffb3a08487e1c429a9']};
const calendar2022 = {includeUnscreened:true,
  omittedLeagues:[...singapore.omittedLeagues,'13994','14173','14391','14417','14388','14268'],
  schedulePin:['.tools/pc2-capacity-tier-crosscheck.json','45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82'],
  teamPin:['.tools/pc2-capacity-2022.json','f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d']};
export const stockholm = {...calendar2022,league:'14173',played:17,selected:7,format:'stockholm-2022-opening-history-v1',
  legacySeries:['641611','659110','659650','660711','661507']};
export const ti2022 = {...calendar2022,league:'14268',played:18,selected:18,format:'ti-2022-opening-history-v1',
  verifyArchivedSlots:true};
export const arlington = {...calendar2022,league:'14417',played:17,selected:12,format:'arlington-2022-opening-history-v1',
  verifyArchivedSlots:true};
export const dubai = {...calendar2022,league:'13994',played:9,selected:6,format:'dubai-2022-opening-history-v1',
  verifyArchivedSlots:true};
export const malaysia = {...calendar2022,league:'14388',played:9,selected:3,format:'malaysia-2022-opening-history-v1',
  verifyArchivedSlots:true};
export const riyadh = {...calendar2022,league:'14391',played:5,selected:2,format:'riyadh-2022-opening-history-v1',
  verifyArchivedSlots:true};
const validId = x => typeof x === 'string' && /^[1-9]\d*$/.test(x);

export async function targets(scope=epic) {
  const [panel,schedule] = await Promise.all([pinned(...panelPin),pinned(...scope.schedulePin)]);
  if (scope.teamPin) {
    const archive=await pinned(...scope.teamPin);
    const teams=new Map(archive.teams.rows.map(row=>[row.match_id,row]));
    assert.equal(teams.size,archive.teams.rows.length);
    const maps=schedule.metadata.rows.filter(m=>String(m.leagueid)===scope.league).map(m=>{
      const pair=teams.get(m.match_id);
      assert(pair && String(pair.leagueid)===scope.league && validId(pair.radiant_team_id) &&
        validId(pair.dire_team_id) && pair.radiant_team_id!==pair.dire_team_id,'missing native team binding');
      return {...m,radiant_team_id:pair.radiant_team_id,dire_team_id:pair.dire_team_id};
    });
    return openingTargets(panel,{maps:{rows:maps}},scope);
  }
  return openingTargets(panel,schedule,scope);
}

export function openingTargets(panel,schedule,scope) {
  const {league}=scope;
  const edition = panel.historical.find(e=>e.editionId===league);
  const metadata = new Map(schedule.maps.rows.filter(m=>String(m.leagueid)===league).map(m=>[m.match_id,m]));
  const selected = edition.rows.filter(r=>r.status==='metadata_candidate');
  assert.equal(edition.rows.length,scope.played);
  assert.equal(edition.played,scope.played);
  assert.equal(selected.length,scope.selected);
  assert.equal(new Set(edition.rows.map(r=>r.meetingId)).size,scope.played,'duplicate scheduled meeting');
  assert.equal(new Set(selected.map(r=>r.seriesId)).size,selected.length,'duplicate native series');
  return selected.map(r=>{
    assert([2,3].includes(r.mapIds.length) && new Set(r.mapIds).size===r.mapIds.length,'invalid BO3 map list');
    const maps = r.mapIds.map(id=>metadata.get(id));
    assert(maps.every(m=>m && m.series_id===r.seriesId && m.series_type===1),'missing or mismatched native map');
    assert(maps.every(m=>Number.isSafeInteger(Number(m.start_time)) && Number(m.start_time)>0 &&
      Number.isSafeInteger(m.duration) && m.duration>0),'invalid map interval');
    maps.sort((a,b)=>Number(a.start_time)-Number(b.start_time));
    assert(maps.slice(1).every((m,i)=>Number(m.start_time)>=Number(maps[i].start_time)+maps[i].duration));
    const first = maps[0];
    return {meetingId:r.meetingId,seriesId:r.seriesId,mapId:first.match_id,start:Number(first.start_time),
      radiant:String(first.radiant_team_id),dire:String(first.dire_team_id)};
  });
}

function slotQuery(fixed) {
  assert(fixed.length>0 && fixed.every(t=>validId(t.mapId)) && new Set(fixed.map(t=>t.mapId)).size===fixed.length);
  return 'SELECT match_id::text AS map, player_slot, account_id::text AS account_id FROM player_matches '+
    'WHERE match_id IN ('+fixed.map(t=>t.mapId).join(',')+') ORDER BY match_id,player_slot';
}

export function verifyArchivedOpenings(fixed,rows,archive,league) {
  const archived=archive.base.targets.filter(t=>t.leagueId===league);
  const targetsBySeries=new Map(archived.map(t=>[t.series,t]));
  assert.equal(targetsBySeries.size,archived.length,'ambiguous archived series');
  const oldSlots=Map.groupBy(archive.history.roster.rows,r=>r.match_id);
  const currentSlots=Map.groupBy(rows,r=>r.map);
  for (const t of fixed) {
    const old=targetsBySeries.get(t.seriesId);
    assert(old && old.firstMap===t.mapId && Number(old.start)===t.start,'archived first map or time changed');
    const accounts=lineup(oldSlots.get(t.mapId)??[]);
    assert(accounts,'missing or invalid archived lineup');
    assert.deepEqual(lineup(currentSlots.get(t.mapId)??[]),accounts,'opening account or side changed');
  }
}

const lookback = Date.parse('2020-01-01T00:00:00Z') / 1000;

function firstAppearances(fixed,rows) {
  const slots = Map.groupBy(rows,r=>r.map), first = new Map();
  for (const t of fixed.toSorted((a,b)=>a.start-b.start)) {
    const accounts = lineup(slots.get(t.mapId) ?? []);
    assert(accounts && accounts.every(a=>BigInt(a)<4294967295n),'invalid opening lineup');
    for (const a of accounts) if (!first.has(a)) first.set(a,t);
  }
  return [...first].sort(([a],[b])=>a.localeCompare(b));
}

export function seedQuery(batch,omittedLeagues) {
  assert(batch.length && batch.every(([id,t])=>validId(id) && validId(t.mapId) && Number.isSafeInteger(t.start)));
  const values = batch.map(([a,t])=>'('+a+'::bigint,'+t.mapId+'::bigint,'+t.start+')').join(',');
  return `SELECT s.account::text AS account,p.match_id::text AS map,p.series_id::text AS series
    FROM (VALUES ${values}) AS s(account,first_map,cutoff)
    CROSS JOIN LATERAL (SELECT m.match_id,m.series_id FROM player_matches a
      JOIN matches m ON m.match_id=a.match_id JOIN leagues l ON l.leagueid=m.leagueid
      WHERE a.account_id=s.account AND a.match_id<s.first_map AND m.start_time>=${lookback}
        AND m.duration>0 AND m.start_time+m.duration<s.cutoff AND m.series_id>0
        AND m.lobby_type=1 AND m.radiant_win IS NOT NULL AND l.tier IN ('premium','professional')
        AND m.leagueid NOT IN (${omittedLeagues.join(',')})
      ORDER BY a.match_id DESC LIMIT 25) p ORDER BY s.account,p.match_id`;
}

export function groupQuery(series) {
  assert(series.length && series.every(validId));
  // Do not filter siblings by time, quality, league or roster: reject the whole
  // group locally if a sibling makes it ineligible.
  return `SELECT m.match_id::text AS match_id,m.series_id::text AS series_id,m.series_type,m.leagueid,
    m.start_time,m.duration,m.radiant_team_id,m.dire_team_id,m.lobby_type,l.tier,
    (m.radiant_win IS NOT NULL) AS has_result,count(*) OVER()::int AS total,
    (SELECT json_agg(json_build_object('player_slot',p.player_slot,'account_id',p.account_id::text)
      ORDER BY p.player_slot) FROM player_matches p WHERE p.match_id=m.match_id) AS slots
    FROM matches m LEFT JOIN leagues l ON l.leagueid=m.leagueid
    WHERE m.series_id IN (${series.join(',')}) ORDER BY m.series_id,m.match_id`;
}

async function collect(dir, fixed, slots, online, partial, scope) {
  const first = firstAppearances(fixed,slots), series = new Set(), seeds = [], groups = [];
  const seedRows=[], maps=[], pending=[];
  for (let i=0;i<first.length;i+=8) {
    const batch=first.slice(i,i+8);
    const page=await capture(dir,'seed-'+i,seedQuery(batch,scope.omittedLeagues),online);
    const rows=JSON.parse(page.body).rows;
    for (const r of rows) {
      assert(validId(r.series) && validId(r.map) && batch.some(([a])=>a===r.account));
      series.add(r.series);
    }
    seedRows.push(...rows);
    seeds.push({bodySha256:page.sha256,fetchedAt:page.fetchedAt});
  }
  const ids=[...series].sort();
  for (let i=0;i<ids.length;i+=25) {
    const batch=ids.slice(i,i+25);
    let page;
    try { page=await capture(dir,'group-'+i,groupQuery(batch),online); }
    catch(e) {
      if (!partial || e.code!=='ENOENT') throw e;
      pending.push(...batch);
      continue;
    }
    const rows=JSON.parse(page.body).rows;
    assert(rows.length && rows.every(r=>r.total===rows.length),'incomplete sibling page');
    assert.deepEqual(new Set(rows.map(r=>r.series_id)),new Set(batch),'missing series');
    maps.push(...rows);
    groups.push({bodySha256:page.sha256,fetchedAt:page.fetchedAt});
  }
  // Recheck old supporting maps outside the capped search separately. They do
  // not increase the history counts used to compare tournament coverage.
  const supplementalIds=(scope.legacySeries??[]).filter(id=>!series.has(id));
  let supplementalMaps=[],supplementalReceipt=null;
  if (supplementalIds.length) {
    let page;
    try { page=await capture(dir,'legacy-siblings',groupQuery(supplementalIds),online); }
    catch(e) { if (!partial || e.code!=='ENOENT') throw e; }
    if (page) {
      supplementalMaps=JSON.parse(page.body).rows;
      assert.deepEqual(new Set(supplementalMaps.map(m=>m.series_id)),new Set(supplementalIds));
      assert(supplementalMaps.every(m=>m.total===supplementalMaps.length));
      supplementalReceipt={bodySha256:page.sha256,fetchedAt:page.fetchedAt};
    }
  }
  return {seeds,groups,maps,seedRows,pending,supplementalMaps,supplementalReceipt};
}

export async function capture(dir,name,query,online) {
  const file=join(dir,name+'.json');
  let receipt;
  try { receipt=JSON.parse(await readFile(file)); }
  catch (e) {
    if (e.code!=='ENOENT' || !online) throw e;
    // At most one request per named receipt in a run. Keep provider cooldown on error.
    const budget = {beforeRequest:async()=>{await delay(Math.max(15000,nextRequestAt-Date.now()));},observe:async(_status,retryAfterMs,remaining)=>{
      if (retryAfterMs>0) console.error('Provider retry-after (ms):',retryAfterMs);
      if (remaining?.minute===0) nextRequestAt=Date.now()+60000;
      if (remaining?.day===0 || remaining?.month===0) quotaExhausted=true;
    }};
    assert(!quotaExhausted,'Provider quota exhausted');
    receipt=await requestExplorer(query,budget);
    const data=JSON.parse(receipt.body);
    assert(data.err===null && Array.isArray(data.rows) && data.rows.length===data.rowCount,'invalid Explorer response');
    await writeFile(file,JSON.stringify(receipt)+'\n',{flag:'wx'});
  }
  assert(receipt.query===query && sha(receipt.body)===receipt.sha256 && Number.isFinite(Date.parse(receipt.fetchedAt)));
  const body=JSON.parse(receipt.body);
  assert(body.err===null && Array.isArray(body.rows) && body.rowCount===body.rows.length);
  return receipt;
}

const identityRowsSha='6431ce0a5cdf1a564aa6916af4de7bd63a08f0b8e1750716bdeb3c65095b2a27';
async function identities(dir) {
  const dump=await readFile(join(dir,'identity.sql'),'utf8');
  const lines=dump.split(/\r?\n/).filter(s=>/^\d+\t/.test(s));
  assert.equal(sha(lines.join('\n')),identityRowsSha,'identity evidence changed');
  const time=s=>s==='\\N'?null:new Date(s).toISOString();
  const observations=lines.map(line=>{
    const [id,playerId,provider,externalAccountId,status,source,ref,event,known,fetched]=line.split('\t');
    return {observationId:'proof:'+id,playerId,provider,externalAccountId,status,source,
      evidenceRef:ref==='\\N'?null:ref,eventAt:time(event),knownAt:time(known),fetchedAt:time(fetched)};
  });
  const proofs=new Map(),identity=new Map();
  for (const [account,rows] of Map.groupBy(observations,o=>o.externalAccountId)) {
    const proof=resolveIdentity(rows,account,null);
    proofs.set(account,proof);
    if (proof.status==='verified') identity.set(account,proof.playerId);
  }
  // The candidate supports one stable Steam32 per player only.
  for (const linked of Map.groupBy([...identity],pair=>pair[1]).values()) {
    if (linked.length>1) for (const [account] of linked) identity.delete(account);
  }
  return {proofs,identity};
}

export function completeHistory(group,scope=epic) {
  const type=group[0]?.series_type;
  const sizeValid=(type===1 && [2,3].includes(group.length)) || (type===2 && [3,4,5].includes(group.length));
  return sizeValid && group.every(m=>m.series_type===type &&
    m.lobby_type===1 && m.has_result===true && ['professional','premium'].includes(m.tier) &&
    !scope.omittedLeagues.includes(String(m.leagueid)) && m.start_time>=lookback);
}

export function screenGroups(maps,scope,protectedIds,identity) {
  const grouped=Map.groupBy(maps,m=>m.series_id);
  const validMaps=[...grouped.values()].filter(group=>completeHistory(group,scope)).flat();
  const {accepted,rejected}=eligibleGroups(validMaps,protectedIds,new Set(validMaps.map(m=>m.leagueid)),identity);
  for (const [series,group] of grouped) if (!completeHistory(group,scope)) {
    rejected.push({series,maps:group.length,reasons:['format_or_professional_map_evidence']});
  }
  return {grouped,validMaps,accepted,rejected};
}

async function analyze(dir,fixed,slotsReceipt,history,scope) {
  const slots=JSON.parse(slotsReceipt.body).rows, rosters=Map.groupBy(slots,r=>r.map);
  assert.equal(rosters.size,fixed.length);
  const {identity,proofs}=await identities(dir), exclusions=await frozenExposures();
  const unionSha=sha(JSON.stringify(Object.fromEntries(Object.entries(exclusions).map(([k,v])=>[k,[...v].sort()]))));
  const panel=await pinned(...panelPin);
  assert.equal(unionSha,panel.unionInventorySha256);
  const byId=new Map(history.maps.map(m=>[m.match_id,m]));
  assert.equal(byId.size,history.maps.length);
  const first=new Map(firstAppearances(fixed,slots));
  for (const batch of Map.groupBy(history.seedRows,r=>r.account).values()) {
    assert(batch.length<=25 && new Set(batch.map(r=>r.map)).size===batch.length,'duplicate or excess seeds');
  }
  for (const seed of history.seedRows) {
    if (history.pending.includes(seed.series)) continue;
    const sibling=byId.get(seed.map), target=first.get(seed.account);
    assert(sibling?.series_id===seed.series && sibling.slots?.some(p=>p.account_id===seed.account),'seed mismatch');
    assert(BigInt(seed.map)<BigInt(target.mapId) && sibling.start_time+sibling.duration<target.start,'seed cutoff mismatch');
  }
  const protectedIds={maps:exclusions.mapIds,series:exclusions.openDotaSeriesIds};
  const {grouped,validMaps,accepted,rejected}=screenGroups(history.maps,scope,protectedIds,identity);
  const acceptedById=new Map(accepted.map(g=>[g.series,g]));
  const meetings=fixed.map(t=>{
    const accounts=lineup(rosters.get(t.mapId));
    const coverage=screenRoster(accounts,t.start,accepted,identity);
    const members=accounts.map((account,i)=>{
      const observed=validMaps.filter(m=>acceptedById.get(m.series_id)?.completedAt<t.start &&
        m.slots.some(p=>p.account_id===account));
      const verified=observed.filter(m=>acceptedById.get(m.series_id).verified);
      return {slot:i<5?i:i+123,account,player:identity.get(account)??null,
        observationIds:proofs.get(account)?.observationIds??[],numericMaps:observed.map(m=>m.match_id),
        verifiedMaps:verified.map(m=>m.match_id)};
    });
    const tenVerified=members.every(m=>m.player!==null) && new Set(members.map(m=>m.player)).size===10;
    assert.equal(coverage.fiveVerified,tenVerified && members.every(m=>m.verifiedMaps.length>=5));
    assert.equal(coverage.fiveNumeric,members.every(m=>m.numericMaps.length>=5));
    return {...t,tenVerified,fiveNumeric:coverage.fiveNumeric,fiveVerified:coverage.fiveVerified,members};
  });
  const accounts=firstAppearances(fixed,slots).map(([a])=>a);
  const omitted=panel.historical.find(e=>e.editionId===scope.league).rows.filter(r=>r.status!=='metadata_candidate');
  let archiveComparison;
  if (scope.legacySeries) {
    const witnesses=history.maps.filter(m=>scope.legacySeries.includes(m.series_id)).concat(history.supplementalMaps);
    const checked=screenGroups(witnesses,scope,protectedIds,identity);
    archiveComparison=await compareStockholmArchive(scope,meetings,checked,history.supplementalReceipt);
  }
  return {format:scope.format,panel:panelPin[1],schedule:scope.schedulePin[1],
    ...(scope.teamPin?{teamBindingsSha256:scope.teamPin[1]}:{}),
    ...(archiveComparison?{archiveComparison}:{}),
    ...(scope.includeUnscreened?{unscreenedMeetings:omitted.map(r=>({meetingId:r.meetingId,reason:r.status}))}:{}),
    unionSha,identityRowsSha,identityBasis:'current verified same-account links, retrospective opening map slots',
    policy:{firstHistoryDate:'2020-01-01',mapsPerAccount:25,excludedLeagueIds:scope.omittedLeagues,
      selection:'latest native match IDs before first opening appearance; all returned siblings considered'},
    slots:{bodySha256:slotsReceipt.sha256,fetchedAt:slotsReceipt.fetchedAt},seeds:history.seeds,groups:history.groups,
    summary:{played:scope.played,screened:meetings.length,slots:slots.length,accounts:accounts.length,
      linkedAccounts:accounts.filter(a=>identity.has(a)).length,tenVerified:meetings.filter(m=>m.tenVerified).length,
      fiveNumeric:meetings.filter(m=>m.fiveNumeric).length,fiveVerified:meetings.filter(m=>m.fiveVerified).length,
      seedRows:history.seedRows.length,historySeries:grouped.size,historyMaps:history.maps.length,
      acceptedSeries:accepted.length,acceptedMaps:accepted.reduce((n,g)=>n+g.accounts.length,0),
      fullyLinkedHistoryMaps:accepted.filter(g=>g.verified).reduce((n,g)=>n+g.accounts.length,0)},
    pendingHistorySeries:history.pending,rejected,meetings,independentlyAdmitted:0,registrationAllowed:false};
}

let quotaExhausted=false, nextRequestAt=0;
export async function runOpeningHistory(args,scope=epic) {
  const [action,dir,out,...extra]=args;
  const online=['slots','collect'].includes(action);
  assert((online || ['analyze','partial'].includes(action)) && dir && !extra.length && Boolean(out)===!online);
  const fixed=await targets(scope);
  const receipt=await capture(dir,'slots',slotQuery(fixed),online);
  const slots=JSON.parse(receipt.body).rows;
  if (scope.verifyArchivedSlots) verifyArchivedOpenings(fixed,slots,await pinned(...scope.teamPin),scope.league);
  if (action==='slots') console.log('Projected player slots:',slots.length,'SHA-256',receipt.sha256);
  else {
    const history=await collect(dir,fixed,slots,online,action==='partial',scope);
    if (!online) {
      const report=await analyze(dir,fixed,receipt,history,scope);
      await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
      console.log(report.summary);
    } else console.log('History receipts:',history.seeds.length,history.groups.length);
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [edition,...args]=process.argv.slice(2);
  const scopes={epic,singapore,stockholm,ti2022,arlington,dubai,malaysia,riyadh};
  assert(Object.hasOwn(scopes,edition),'Expected '+Object.keys(scopes).join(', '));
  await runOpeningHistory(args,scopes[edition]);
}
