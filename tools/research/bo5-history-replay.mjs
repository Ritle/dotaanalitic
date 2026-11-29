import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {reserve} from './bo5-dl28-qualifiers.mjs';
import {prepareReconciled,reportReconciled,summarize} from './bo5-reconciled-replay.mjs';
import {resolveRoster} from './bo3-fresh-paired-replay.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';
import {exposureSnapshot,fromKeys,sharedExposure} from './shared-exposure.mjs';

const shortfallPin=['.tools/s3-09-bo5-history-shortfall.json','a6906c9300ba44e9d0f7199e438eacc4297f4483e5169d6d377f24bbd1d5949c'];
const registration='1d1c05d';
const orderedBindings=rows=>rows.map(p=>p.playerId+':'+p.accountId).sort();
const earlier=(a,b)=>BigInt(a.startedAtUs)<BigInt(b.completedAtUs);
const timeUs=seconds=>String(BigInt(seconds)*1000000n);
const save=async (path,value)=>{
  const bytes=JSON.stringify(value,null,2)+'\n';
  await writeFile(path,bytes,{flag:'wx'});
  return sha(bytes);
};

export function scopeGroups(shortfall,baseline,registry) {
  const reservedMaps=new Set([...baseline.excludedIds,...registry.inventory.mapIds]);
  const reservedSeries=new Set([...baseline.excludedSeries.map(key=>key.slice('opendota:'.length)),
    ...registry.inventory.openDotaSeriesIds]);
  const groups=shortfall.meetings.flatMap(meeting=>meeting.groups.filter(g=>!g.reasons.length).map(g=>{
    const [league,series]=g.group.split('/');
    const reservedMembers=g.membership.filter(id=>reservedMaps.has(id));
    const reservedSeriesId=reservedSeries.has(series);
    return {league,series,checkedAgainst:meeting.id,ids:g.membership,reservedMembers,reservedSeriesId};
  }));
  const ids=groups.flatMap(g=>g.ids);
  assert.equal(new Set(ids).size,ids.length,'duplicate map across groups');
  assert.equal(new Set(groups.map(g=>g.series)).size,groups.length,'ambiguous OpenDota series ID');
  return groups;
}

const canFetch=group=>!group.reservedSeriesId && !group.reservedMembers.length;

export function terminalScore(rows) {
  const winsNeeded=new Map([[0,1],[1,2],[2,3],[3,null]]);
  const first=rows[0];
  if(!first || !winsNeeded.has(first.series_type)) return null;
  const needed=winsNeeded.get(first.series_type);
  if(needed===null && rows.length!==2) return null;
  const score={[first.radiant]:0,[first.dire]:0};
  let end=0;
  for(const row of rows.toSorted((a,b)=>a.start_time-b.start_time)) {
    if(row.series_type!==first.series_type || !Object.hasOwn(score,row.radiant) || !Object.hasOwn(score,row.dire) ||
        row.radiant===row.dire || typeof row.radiant_win!=='boolean' ||
        row.start_time<end || Object.values(score).includes(needed)) return null;
    score[row.radiant_win?row.radiant:row.dire]++;
    end=row.start_time+row.duration;
  }
  return needed===null || Object.values(score).includes(needed)?score:null;
}

function validateGroup(group,source,metadata,known,resolve,cutoff,fetchedAt) {
  const rows=[];
  for(const id of group.ids) {
    const row=source.get(id), original=metadata.get(id);
    if(!row) return {status:'OUTCOME_ROW_MISSING'};
    assert(original && original.series===group.series && original.league===group.league);
    const fields=['series','league','start_time','duration','radiant','dire','lobby_type','tier'];
    if(fields.some(key=>row[key]!==original[key]) || JSON.stringify(row.players)!==JSON.stringify(original.players))
      return {status:'METADATA_CHANGED'};
    if(typeof row.radiant_win!=='boolean' || (row.start_time+row.duration)*1000>=cutoff ||
        (row.start_time+row.duration)*1000>Date.parse(fetchedAt)) return {status:'OUTCOME_OR_CLOCK_INVALID'};
    rows.push({...row,series_type:original.series_type});
  }
  const score=terminalScore(rows);
  if(!score) return {status:'TERMINAL_SCORE_UNVERIFIED'};
  const maps=[];
  const seriesKey='opendota:'+group.series;
  const memberIds=new Set(group.ids);
  if(known.series.get(seriesKey)?.some(m=>!memberIds.has(m.matchId))) return {status:'BASELINE_MEMBERSHIP_CONFLICT'};
  const sidesByPlayer=new Map();
  for(const row of rows) {
    const players=row.players.map(([,account])=>resolve(account));
    if(players.some(p=>!p) || new Set(players.map(p=>p.playerId)).size!==10) return {status:'IDENTITY_UNVERIFIED'};
    for(const [i,player] of players.entries()) {
      const team=i<5?row.radiant:row.dire;
      if(sidesByPlayer.has(player.playerId) && sidesByPlayer.get(player.playerId)!==team) return {status:'SIDE_CONFLICT'};
      sidesByPlayer.set(player.playerId,team);
    }
    const map={matchId:row.id,seriesKey,isPro:true,startedAtUs:timeUs(row.start_time),
      completedAtUs:timeUs(row.start_time+row.duration),teamA:players.slice(0,5),teamB:players.slice(5),teamAWon:row.radiant_win};
    const prior=known.maps.get(map.matchId);
    if(prior) {
      const same=Object.keys(map).filter(key=>!['teamA','teamB'].includes(key)).every(key=>map[key]===prior[key]) &&
        ['teamA','teamB'].every(side=>orderedBindings(map[side]).join()===orderedBindings(prior[side]).join());
      if(!same) return {status:'BASELINE_OUTCOME_CONFLICT'};
    }
    maps.push(map);
  }
  return {status:'VERIFIED',score,lastCompletionUs:String(BigInt(Math.max(...rows.map(m=>m.start_time+m.duration)))*1000000n),maps};
}

export function overlapsByGroup(groups,history) {
  const byPlayer=Map.groupBy(history.flatMap(m=>[...m.teamA,...m.teamB].map(p=>({id:p.playerId,map:m}))),p=>p.id);
  const conflicts=new Set();
  for(const group of groups) {
    for(const map of group.maps) {
      for(const player of [...map.teamA,...map.teamB]) {
        const observed=byPlayer.get(player.playerId)??[];
        for(const prior of observed) {
          if(prior.map.matchId===map.matchId || !earlier(map,prior.map) || !earlier(prior.map,map)) continue;
          conflicts.add(group.series);
          if(prior.series) conflicts.add(prior.series);
        }
        observed.push({map,series:group.series});
        byPlayer.set(player.playerId,observed);
      }
    }
  }
  return conflicts;
}

export async function verifiedHistoryGroups(prepared,gate,digest,outcomesPin,shortfall) {
  const outcomeFile=await pinned(...outcomesPin);
  const allowed=gate.groups.filter(canFetch);
  const ids=allowed.flatMap(g=>g.ids).sort();
  assert.equal(outcomeFile.gateSha,digest);
  assert.equal(outcomeFile.snapshotSha,sha(await registrationSnapshot(allowed,ids,digest)));
  const source=new Map(verifyPage(outcomeFile.receipt,sourceQuery('outcomes',ids)).map(r=>[r.id,r]));
  assert([...source.keys()].every(id=>ids.includes(id)));
  const raw=await pinned(...shortfall.inputs.metadata);
  const metadata=new Map(verifyPage(raw.metadata,raw.metadata.query).map(r=>[r.id,r]));
  const past=[...prepared.history.maps,...prepared.extra.maps];
  const known={maps:new Map(past.map(m=>[m.matchId,m])),series:Map.groupBy(past,m=>m.seriesKey)};
  assert.equal(known.maps.size,past.length);
  const proof=new Set(prepared.inventory.source.identities.filter(i=>i.provider==='opendota' && i.status==='verified' && i.evidenceRef)
    .map(i=>i.externalAccountId));
  const identity=resolveRoster(prepared.inventory.source.identities);
  const resolve=id=>proof.has(id)?identity(id):null;
  const cutoffs=new Map(shortfall.meetings.map(m=>[m.id,Date.parse(m.start)]));
  const results=gate.groups.map(g=>{
    if(!canFetch(g)) return {...g,status:'SHARED_EXCLUSION'};
    return {...g,...validateGroup(g,source,metadata,known,resolve,cutoffs.get(g.checkedAgainst),outcomeFile.receipt.fetchedAt)};
  });
  const conflicts=overlapsByGroup(results.filter(g=>g.status==='VERIFIED'),past);
  for(const g of results) if(conflicts.has(g.series)) g.status='PLAYER_TIME_OVERLAP';
  const admitted=results.filter(g=>g.status==='VERIFIED');
  const groups=admitted.map(g=>{
    // Preserve the whole-group cutoff even if a sibling was already in the baseline.
    return {latestCompletionUs:g.lastCompletionUs,maps:g.maps.filter(m=>!known.maps.has(m.matchId))};
  });
  const groupResults=results.map(({maps,...g})=>({...g,
    newMapIds:g.status==='VERIFIED'?maps.filter(m=>!known.maps.has(m.matchId)).map(m=>m.matchId):[]}));
  return {groups,groupResults,reservationSha:outcomeFile.snapshotSha};
}

async function review(gate,digest,outcomesPin,shortfall,baseline) {
  const prepared=await prepareReconciled();
  assert.deepEqual(reportReconciled(prepared),baseline,'previous replay changed');
  const {groups,groupResults,reservationSha}=await verifiedHistoryGroups(prepared,gate,digest,outcomesPin,shortfall);
  const updated=reportReconciled(prepared,groups);
  const beforeById=new Map(baseline.rows.map(row=>[row.id,row]));
  const common=updated.rows.filter(row=>row.probability!==null && beforeById.get(row.id).probability!==null);
  const recovered=updated.rows.filter(row=>row.probability!==null && beforeById.get(row.id).probability===null);
  const compare=common.map(row=>beforeById.get(row.id));
  return {format:'bo5-history-replay-v1',registration,purpose:'development_only',independent:false,deployable:false,
    availability:baseline.availability,lineupBasis:baseline.lineupBasis,recipe:baseline.recipe,minimumRequired:baseline.minimumRequired,
    inputs:{shortfall:shortfallPin,baseline:shortfall.inputs.replay,metadata:shortfall.inputs.metadata,outcomes:outcomesPin},
    gateSha:digest,reservationSha,groupResults,
    before:baseline.summary,after:updated.summary,mainEvents:updated.mainEvents,qualifiers:updated.qualifiers,
    paired:{before:summarize(compare),after:summarize(common)},recovered:recovered.map(row=>row.id),rows:updated.rows};
}

function registrationSnapshot(groups,ids,digest) {
  return exposureSnapshot('series-review',{bo5HistoryGate:digest},fromKeys(ids,groups.map(g=>JSON.stringify(['opendota',g.series]))));
}

async function captureOutcomes(gate,digest,path) {
  const groups=gate.groups.filter(canFetch);
  const ids=groups.flatMap(g=>g.ids).sort();
  const snapshot=await registrationSnapshot(groups,ids,digest);
  const snapshotSha=sha(snapshot);
  let current=await sharedExposure(process.env.RESEARCH_DATABASE_URL);
  if(!current.revisions.includes(snapshotSha)) await reserve(gate,snapshot);
  current=await sharedExposure(process.env.RESEARCH_DATABASE_URL);
  assert.deepEqual(current.revisions,[...gate.inputs.registry.revisions,snapshotSha].sort(),'registry changed since the gate');
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
    const query=sourceQuery('outcomes',ids);
    const receipt=await requestExplorer(query,budget);
    const rows=verifyPage(receipt,query);
    return {rows:rows.length,sha256:await save(path,{gateSha:digest,snapshotSha,receipt})};
  } finally {await db.destroy();}
}

async function main() {
  const [mode,file,digest,out,...extra]=process.argv.slice(2);
  assert(file && digest && out);
  const shortfall=await pinned(...shortfallPin);
  const baseline=await pinned(...shortfall.inputs.replay);
  if(mode==='gate') {
    assert.equal(extra.length,0);
    const registry=await pinned(file,digest);
    const groups=scopeGroups(shortfall,baseline,registry);
    assert.equal(groups.length,33);
    assert.equal(groups.flatMap(g=>g.ids).length,77);
    const allowed=groups.filter(canFetch);
    const gate={format:'bo5-history-outcome-gate-v1',registration,
      inputs:{shortfall:shortfallPin,registry},groups};
    console.log({sha256:await save(out,gate),groups:allowed.length,maps:allowed.flatMap(g=>g.ids).length});
    return;
  }
  const gate=await pinned(file,digest);
  assert.equal(gate.format,'bo5-history-outcome-gate-v1');
  assert.equal(gate.registration,registration);
  assert.deepEqual(gate.inputs.shortfall,shortfallPin);
  assert.deepEqual(gate.groups,scopeGroups(shortfall,baseline,gate.inputs.registry));
  if(mode==='capture') {
    assert.equal(extra.length,0);
    console.log(await captureOutcomes(gate,digest,out));
  } else {
    assert(mode==='review' && extra.length===2);
    const [receiptSha,output]=extra;
    const report=await review(gate,digest,[out,receiptSha],shortfall,baseline);
    console.log({sha256:await save(output,report),coverage:report.after.ready,recovered:report.recovered});
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main();
