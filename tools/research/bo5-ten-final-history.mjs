import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {pinned, sha} from './bo3-premier-details.mjs';
import {historyQuery} from './bo5-finalist-history.mjs';
import {historyAccountReviews} from '../../packages/ingestion/dist/index.js';
import {lineup} from './review-earlier-bo3-history.mjs';

const inputs = {
  ti24: ['.tools/s1-08-bo2-valve-league.json','7e11bc0e168dc0fe3f783938c4a0b9af8d8a64548ded2dbc8a4c5c452df44b09'],
  epl: ['.tools/bo5-bracket33-17381.json','3d78b0cc531b682851f372b8c492b427ee250cb4c53c6f8a62f07bfb1a46c97c'],
  brackets: ['.tools/s3-09-bo5-bracket-gaps.json','c1d238e73ed7569269167ad3146ad2f5b7a67d661d25fee2691706ad1e04e2ed'],
  replay: ['.tools/s3-09-bo5-history-replay.json','bf1d9645f3c8d2686bb84a6820e99a174ed73321bfcf3d491af7d699f8eeb90a'],
  policy: ['.tools/s3-09-bo5-reconciled-replay.json','3b418366f489cce03d9df219a3028616fc8a6a66e7ab2cba175b44a27b98bc8e'],
  archive: ['.tools/bo5-inventory-20261128/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'],
  timing: ['.tools/s3-09-bo5-historical-rest.json','1167d0365f88f13cc6566a6c3d753a3a611e739055ba9437a6ada7b943ee81ee'],
  slots: ['.tools/bo5-inventory-20261128/first-map-slots.json','b3b9b8fe0f450e198c941d7bba0edfd277e4be100ffdb2ad6b29d761ef35e20c'],
  receipt: ['.tools/bo5-incomplete-receipt.json','6fbc11ef1f395eb4fef7e4b5bdd228ec65b58e6fa7c2aa7dfe74bbbee2e6b6dd'],
  inventory: ['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
  earlier: ['.tools/bo5-finalists-20261128/s3-09-bo5-finalist-input.json.gz','62a4c8402fb969f74ce5b5f02bc1a37f54cc8f31c166b6e621c9a62aae880ee5'],
  recent: ['.tools/bo5-history-shortfall-source.json','bdda48b013b2bb9bfc0e6fbd667101b73650cbef2065e0125f2ad8a991bc6b53'],
  reviews: ['.tools/bo5-account-sources/s3-09-bo5-finalist-accounts.json','fb9eb6692a6fb1fb4a5ef4933f0729be415cc5d1b899a12f9bc851ecc9c9fc26'],
  registry: ['.tools/bo5-account-sources/sources.json.gz','691287e1752e985321b05c9cea558348e7a40b662a82a021e996001dbb290b58']
};
const slotNumbers = [0,1,2,3,4,128,129,130,131,132];
const seconds = iso => Date.parse(iso)/1000;
const min = values => Math.min(...values);
const dedup = values => [...new Set(values)];
const toAccounts = slots => {
  const accounts = lineup((slots ?? []).map(([player_slot,account_id]) => ({player_slot,account_id})));
  return accounts?.every(id => BigInt(id)<4294967295n) ? accounts : null;
};
async function readPin(pin) {
  if (!pin[0].endsWith('.gz')) return pinned(...pin);
  const bytes = await readFile(pin[0]);
  assert.equal(sha(bytes), pin[1]);
  return JSON.parse(gunzipSync(bytes));
}

// Only timestamps, numeric participants and IDs are considered here. These rows are discovery leads.
export function indexMetadata(raw, excludedMaps, excludedSeries) {
  const maps = new Map();
  for (const r of raw) {
    if (excludedMaps.has(r.id) || excludedSeries.has(r.series)) continue;
    const accounts = toAccounts(r.slots);
    if (!accounts) continue;
    assert(Number.isSafeInteger(r.start_time) && r.start_time>0 && Number.isSafeInteger(r.duration) && r.duration>0);
    const map = {id:r.id, series:r.series, league:r.league, start:r.start_time, end:r.start_time+r.duration, accounts};
    if (maps.has(map.id)) assert.deepEqual(maps.get(map.id), map, 'conflicting archived map');
    else maps.set(map.id,map);
  }
  return [...maps.values()];
}

export function candidates(maps, accounts, cutoff, warmup, used) {
  const byAccount = new Map(accounts.map(id => [id,{allDates:[],inWindow:[]}]));
  for (const map of maps) {
    if (used.has(map.id) || map.end>=cutoff) continue;
    for (const account of map.accounts) {
      const counts = byAccount.get(account);
      if (!counts) continue;
      counts.allDates.push(map.id);
      if (map.start>=warmup) counts.inWindow.push(map.id);
    }
  }
  return byAccount;
}

// These IDs establish team participation only. Completion clocks and actual players need separate evidence.
export function teamLeads(valve, target, warmup, blockedMaps, blockedSeries) {
  const finals=valve.series_infos.filter(s=>String(s.series_id)===target.series);
  assert.equal(finals.length,1);
  const final=finals[0];
  assert.deepEqual(final.match_ids.map(String),target.maps);
  assert.equal(final.start_time,seconds(target.start));
  const teams=[final.team_id_1,final.team_id_2];
  assert(teams.every(id=>Number.isSafeInteger(id) && id>0) && teams[0]!==teams[1]);
  return teams.map(team=>{
    const rows=valve.series_infos.filter(s=>[s.team_id_1,s.team_id_2].includes(team) &&
      s.start_time>=warmup && s.start_time<final.start_time && s.match_ids.length &&
      !blockedSeries.has(String(s.series_id)) && s.match_ids.every(id=>!blockedMaps.has(String(id))))
      .toSorted((a,b)=>b.start_time-a.start_time).slice(0,5);
    return {team:String(team),series:rows.map(s=>({id:String(s.series_id),start:s.start_time,maps:s.match_ids.map(String)}))};
  });
}

async function run() {
  const data = Object.fromEntries(await Promise.all(Object.entries(inputs).map(async ([key,pin])=>[key,await readPin(pin)])));
  const {brackets, replay, policy, archive, timing, slots, receipt, inventory, earlier, recent, reviews, registry} = data;
  assert.equal(reviews.revision,earlier.identities.revision);
  assert.equal(reviews.parentHash,registry.parentHash);
  const targets = brackets.rows.filter(r=>r.probabilityUpper===null);
  assert.equal(targets.length,10);
  assert.equal(new Set(targets.map(t=>t.series)).size,10);
  assert(targets.every(r=>r.stage==='main' && r.completedBeforeFinal));
  assert.equal(sha(receipt.body),receipt.sha256);
  const incomplete = JSON.parse(receipt.body).rows;
  const fixtures = targets.map(({series,edition}) => {
    const seen = replay.rows.find(r=>r.id===series);
    const meeting = archive.meetings.find(m=>m.openDotaSeriesId===series);
    const maps = seen?.mapIds ?? meeting.mapIds;
    if (meeting) {
      assert(meeting.valveList && meeting.archivedFiveEach);
      assert.deepEqual(meeting.mapIds,maps);
    }
    const first = maps[0];
    const rawSlots = slots.rows.filter(r=>r.match_id===first);
    const other = incomplete.find(m=>m.id===first);
    const historic = timing.rows.find(r=>r.series===series && r.status==='verified');
    const start = seen?.start ?? historic.finalStart;
    const accounts = rawSlots.length ? lineup(rawSlots) : toAccounts(other?.players);
    assert(accounts?.every(id=>BigInt(id)<4294967295n));
    if (other) {
      assert(other.series===series && other.league===(seen?.league??meeting.leagueId) && other.start_time===seconds(start));
      assert.deepEqual(accounts,toAccounts(other.players));
    }
    if (seen) assert(seen.probability===null && !seen.addedMapIds.length);
    return {series,edition,start,maps,accounts,used:seen?.priorMapIds??[],previousMinimum:seen?.minimum??null};
  });
  const protectedMaps = new Set([...policy.excludedIds,...fixtures.flatMap(t=>t.maps)]);
  const protectedSeries = new Set([...policy.excludedSeries.map(key=>key.replace(/^opendota:/,'')),...fixtures.map(t=>t.series)]);
  const raw = earlier.pages.flatMap((page,index)=>{
    const t=earlier.targets[index];
    assert(page.id===t.id && page.querySha256===sha(historyQuery(t,earlier.excluded)));
    return page.rows;
  });
  assert.equal(sha(recent.metadata.body),recent.metadata.sha256);
  for (const r of JSON.parse(recent.metadata.body).rows) {
    if (r.lobby_type===1 && ['professional','premium'].includes(r.tier) && r.result_recorded===true)
      raw.push({...r,slots:r.players});
  }
  const metadata=indexMetadata(raw,protectedMaps,protectedSeries);
  const bindings=earlier.identities.bindings;
  const research=new Map(reviews.accounts.filter(r=>r.status==='numeric_proof').map(r=>[r.account,r]));
  const targetAccounts=dedup(fixtures.flatMap(t=>t.accounts));
  const {reviews:official}=historyAccountReviews(registry.sources.registry,targetAccounts,registry.sources.reviewedAt);
  const profiles=new Map(official.map(r=>[r.accounts[0].accountId,r.accounts[0].alias]));
  const existing=new Map(inventory.source.candidates.map(m=>[m.matchId,m]));
  const warmup=seconds(policy.warmup);
  const rows=fixtures.map(t=>{
    const cutoff=seconds(t.start);
    const used=new Set(t.used);
    assert.equal(used.size,t.used.length);
    const confirmed=t.used.map(id=>{
      const m=existing.get(id);
      assert(!protectedMaps.has(id) && m.isPro===true && m.outcome.status==='verified' &&
        Number(m.startedAtUs)/1e6>=warmup && Number(m.endedAtUs)/1e6<cutoff);
      const participants=toAccounts(m.receiptPlayers.map(p=>[p.playerSlot,p.sourceAccountId]));
      assert(participants);
      return participants;
    });
    const possible=candidates(metadata,t.accounts,cutoff,warmup,used);
    const players=t.accounts.map((account,index)=>{
      const extra=possible.get(account);
      return {slot:slotNumbers[index],account,cataloguePlayer:bindings[account]??null,
        researchIdentity:research.get(account)?.status??null,registryAlias:profiles.get(account)??null,
        usedMaps:confirmed.filter(ids=>ids.includes(account)).length,extraArchiveMaps:extra.allDates.length,
        extraWindowMaps:extra.inWindow.length,extraWindowIds:extra.inWindow};
    });
    const minimumUsed=min(players.map(p=>p.usedMaps));
    if(t.previousMinimum!==null) assert.equal(minimumUsed,t.previousMinimum);
    const source = [data.ti24,data.epl].find(v=>v.series_infos.some(s=>String(s.series_id)===t.series));
    return {series:t.series,edition:t.edition,start:t.start,firstMap:t.maps[0],beforeWarmup:cutoff<=warmup,
      teamLeads:source?teamLeads(source,t,warmup,protectedMaps,protectedSeries):[],
      replayed:t.previousMinimum!==null,minimumUsed,minimumWithWindowCandidates:min(players.map(p=>p.usedMaps+p.extraWindowMaps)),
      minimumWithAllDateCandidates:min(players.map(p=>p.usedMaps+p.extraArchiveMaps)),
      missingCatalogue:players.filter(p=>!p.cataloguePlayer).map(p=>p.account),
      missingReviewedBinding:players.filter(p=>!p.cataloguePlayer && !p.researchIdentity).map(p=>p.account),players};
  });
  return {format:'bo5-ten-final-history-v1',registration:'2f45e2d',independent:false,deployable:false,
    inputs,inventoryMultipart:'aaa543281cd1d473562bb2d9217fe94920d815a261f924aeef2609e1a24865c9',
    warmup:policy.warmup,minimumRequired:policy.minimumRequired,identityRevision:earlier.identities.revision,
    uniqueMetadataMaps:metadata.length,rows};
}

export function screenLeads(leads, inventory) {
  const mapIds=new Set(inventory.mapIds), seriesIds=new Set(inventory.openDotaSeriesIds);
  const series=new Map(leads.flatMap(team=>team.series.map(row=>[row.id,row])));
  return [...series.values()].map(row=>{
    const seriesHit=seriesIds.has(row.id), mapHits=row.maps.filter(id=>mapIds.has(id));
    return {...row,seriesHit,mapHits,directOverlap:seriesHit || mapHits.length>0};
  });
}

async function screen() {
  const sources={
    history:['.tools/s3-09-bo5-ten-final-history.json','897e04e9950a34d33eebcdf62a0590079d4318635608dbe2c7ac7db67a187c33'],
    exposure:['.tools/bo5-ten-exposure.json','c981b95e4bb375373312c89a347b8b5957ec2dd7a530c6107e210977ec1e8981']
  };
  const [history,exposure]=await Promise.all(Object.values(sources).map(pin=>pinned(...pin)));
  return {format:'bo5-ten-team-lead-screen-v1',sources,observedAt:exposure.observedAt,revisions:exposure.revisions,
    basis:'direct_opendota_map_and_series_ids_only',rows:history.rows.filter(r=>r.teamLeads.length).map(r=>({
      series:r.series,edition:r.edition,previous:screenLeads(r.teamLeads,exposure.inventory)}))};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2);
  const screenOnly=args[0]==='screen';
  const [out,...extra]=screenOnly?args.slice(1):args;
  assert(out && !extra.length,'expected [screen] new-output-path');
  const bytes=JSON.stringify(screenOnly?await screen():await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
