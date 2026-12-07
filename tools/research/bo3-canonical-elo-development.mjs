import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {prepareV1MapHistory} from '../../packages/db/dist/v1-data.js';
import {releaseHistorySource} from '../../packages/db/dist/v1-release-inventory.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {historyGuard, pairedSummary, verdict} from './bo3-player-history-comparison.mjs';
import {scoreVerifiedBO3Lineups} from './bo3-player-history-contract.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {pinned, sha} from './research-inputs.mjs';

const priorPin = ['.tools/s309-bo3-player-history-comparison-r2.json','b27e7d6fef5ec5318059a59c5a620933c41c1d151e939483fcb533369d4176e4'];
const registryPin = ['.tools/bo3-identity-1452.json','460556b66019c32ba52b05ad94dce9844f9d8471acf6a02c6958c79cb5edc24a'];
const digest = value => sha(JSON.stringify(value));

// Negative keys are private Elo states for individual Steam32s without a verified owner.
// Such a slot can contribute an opponent rating but cannot verify a target player.
export function canonicalSides(map, owners, target = false) {
  const member = ({accountId}) => ({accountId, playerId:owners.get(accountId) ?? (target ? null : '-'+accountId)});
  const teamA = map.teamA.map(member), teamB = map.teamB.map(member);
  const ids = [...teamA,...teamB].map(p => p.playerId);
  if (teamA.length !== 5 || teamB.length !== 5 || ids.includes(null) || new Set(ids).size !== 10) return null;
  return {teamA,teamB};
}

export function historyBefore(map, seriesEnd, cutoff) {
  return seriesEnd != null && BigInt(map.startedAtUs) < BigInt(map.completedAtUs) &&
    BigInt(map.completedAtUs) <= seriesEnd && seriesEnd < BigInt(cutoff);
}

function extract(inventory) {
  const source = releaseHistorySource(inventory.source);
  assert.equal(source.syntheticOnly,false);
  const from = BigInt(Date.parse(source.request.fromAt))*1000n;
  const selected = {...source,candidates:source.candidates.filter(m => BigInt(m.startedAtUs)>=from)};
  const {report} = prepareV1MapHistory(selected);
  const raw = new Map(selected.candidates.map(m => [m.matchId,m]));
  const examples = new Map(report.examples.map(e => [e.matchId,e]));
  const maps = [];
  for (const a of report.assessments) {
    if (!a.dataEligible && !(a.reasons.length===1 && a.reasons[0]==='CURRENT_IDENTITIES_UNVERIFIED')) continue;
    const m = raw.get(a.matchId), e = examples.get(a.matchId);
    const slots = m.players.toSorted((x,y) => x.playerSlot-y.playerSlot);
    const side = (five, ids) => five.map((p,i) => ({accountId:p.sourceAccountId,playerId:ids?.[i] ?? null}));
    maps.push({matchId:m.matchId, seriesKey:a.seriesKey, startedAtUs:m.startedAtUs, completedAtUs:m.endedAtUs,
      teamAWon:m.radiantWin, isPro:m.isPro, payloadSha256:m.outcome.sourceEvidence.payloadSha256,
      teamA:side(slots.slice(0,5),e?.inputs.teamAPlayerIds), teamB:side(slots.slice(5),e?.inputs.teamBPlayerIds),
      previouslyUnverified:!a.dataEligible});
  }
  return maps;
}

function knownSeriesEnds(inventories) {
  const ends = new Map();
  for (const {source} of inventories) {
    const aliases = new Map(source.aliases.filter(a => a.provider==='opendota').map(a => [a.seriesId,'opendota:'+a.providerSeriesId]));
    for (const m of source.candidates) {
      const key = aliases.get(m.seriesId);
      if (!key || ends.get(key)===null) continue;
      if (!m.endedAtUs) ends.set(key,null);
      else if (BigInt(m.endedAtUs)>(ends.get(key) ?? 0n)) ends.set(key,BigInt(m.endedAtUs));
    }
  }
  return ends;
}

export function score(history,target) {
  let players;
  const result = replayRolling(history,[],target,[],'per_map',undefined,undefined,
    (teamA,teamB) => { players = {teamA,teamB}; });
  const direct = result.difference===null ? null : eloLink(result.difference);
  const candidate = scoreVerifiedBO3Lineups(players.teamA,players.teamB);
  assert.equal(candidate===null,direct===null);
  return {...players,direct,candidate,reasons:result.reasons};
}

export async function compareCanonical() {
  const prior = await pinned(...priorPin), registry = await pinned(...registryPin);
  const {owners,byPlayer} = verifiedLinks(registry);
  const {original,expanded,reviewed,reserved,local,premier} = prior.sources;
  const [base,more,review,bo5,tests,compressed] = await Promise.all([
    pinned(...original),pinned(...expanded),pinned(...reviewed),pinned(...reserved),pinned(...local),readFile(premier[0])
  ]);
  assert.equal(sha(compressed),premier[1]);
  const april = JSON.parse(gunzipSync(compressed));
  const inventories = [base,more,april];
  const removed = review.historyReview.removed;
  const guard = historyGuard(inventories,
    new Set([...bo5.excludedIds,...removed.map(r=>r.mapId),...tests.rows.map(r=>r.mapId)]),
    new Set([...bo5.excludedSeries,...removed.map(r=>r.series),...tests.rows.filter(r=>r.seriesId).map(r=>'opendota:'+r.seriesId)]),
    new Set(prior.excludedEditions));
  const ends = knownSeriesEnds(inventories);
  const maps = new Map();
  for (const map of [...extract(more),...extract(april)]) {
    if (guard(map)) continue;
    if (maps.has(map.matchId)) assert.deepEqual(maps.get(map.matchId),map,'conflicting map in two inventories');
    maps.set(map.matchId,map);
  }
  const canonical = new Map();
  for (const m of maps.values()) {
    const sides = canonicalSides(m,owners);
    if (sides) canonical.set(m.matchId,{...m,...sides});
  }
  const additional = [...canonical.values()].filter(m=>m.previouslyUnverified);
  const historySets = new Map(), frames = [], multiAccountAppearances = [];
  for (const old of prior.rows) {
    const {edition,seriesId} = old;
    if (!old.teamA) {
      frames.push({edition,seriesId,direct:null,candidate:null,reasons:old.reasons});
      continue;
    }
    const priorSet = prior.historySets[old.historySetSha256];
    assert.equal(digest(priorSet),old.historySetSha256);
    const previous = priorSet.allowed.map(id => {
      const m = maps.get(id);
      assert(m && !m.previouslyUnverified,'missing archived map '+id);
      return m;
    });
    const target = {seriesKey:'opendota:'+seriesId,cutoffAtUs:old.cutoffAtUs,mapIds:[old.openingMapId],
      teamA:old.teamA,teamB:old.teamB};
    const control = score(previous,target);
    for (const field of ['teamA','teamB','direct','candidate','reasons']) assert.deepEqual(control[field],old[field]);
    const sides = canonicalSides(target,owners,true);
    if (!sides) {
      frames.push({edition,seriesId,direct:null,candidate:null,reasons:['UNVERIFIED_OR_DUPLICATE_TARGET_PLAYER']});
      continue;
    }
    const beforeStart = m=>historyBefore(m,ends.get(m.seriesKey),target.cutoffAtUs);
    const fixed = priorSet.allowed.map(id=>canonical.get(id)).filter(m=>m && beforeStart(m));
    const canonicalTarget = {...target,...sides};
    const fixedHistory = score(fixed,canonicalTarget);
    const used = [...fixed,...additional.filter(beforeStart)];
    const ids = used.map(m=>m.matchId).sort();
    const historySetSha256 = digest(ids);
    historySets.set(historySetSha256,ids);
    const result = score(used,canonicalTarget);
    for (const p of [...result.teamA,...result.teamB]) {
      const accounts = byPlayer.get(p.playerId);
      if (accounts.length===1) continue;
      const counts = Object.fromEntries(accounts.map(a=>[a,0]));
      for (const m of used) for (const slot of [...m.teamA,...m.teamB]) {
        if (slot.playerId===p.playerId) counts[slot.accountId]++;
      }
      assert.equal(Object.values(counts).reduce((a,b)=>a+b,0),p.completedMaps);
      multiAccountAppearances.push({edition,seriesId,...p,mapsByAccount:counts});
    }
    frames.push({edition,seriesId,openingMapId:old.openingMapId,cutoffAtUs:target.cutoffAtUs,
      teamIds:old.teamIds,historySetSha256,priorCandidate:control.candidate,
      fixedHistoryCandidate:fixedHistory.candidate,...result});
  }
  const snapshotsSha256 = digest(frames);
  const rows = frames.map((f,i)=>({...f,teamAWon:prior.rows[i].teamAWon}));
  const byEdition = Object.fromEntries(Object.keys(prior.byEdition).map(e=>[e,pairedSummary(rows.filter(r=>r.edition===e))]));
  const usedIds = new Set([...historySets.values()].flat());
  const fixedPairs = frames.filter(f=>Number.isFinite(f.fixedHistoryCandidate) && Number.isFinite(f.priorCandidate));
  const result = {format:'bo3-canonical-elo-development-v1', independent:false, deployable:false,
    priorPin,registryPin,registryRevision:registry.revision,snapshotsSha256, availability:prior.availability,
    codeSha256:sha(await readFile(new URL(import.meta.url))), played:rows.length, historyMaps:usedIds.size,
    additionalMapIds:additional.filter(m=>usedIds.has(m.matchId)).map(m=>m.matchId).sort(),
    removedPriorMapIds:prior.historyEvidence.filter(m=>!usedIds.has(m.matchId)).map(m=>m.matchId),
    changedScores:rows.filter((r,i)=>r.candidate!==prior.rows[i].candidate).length,
    fixedHistoryCompared:fixedPairs.length,
    maxFixedHistoryChange:fixedPairs.length ? Math.max(...fixedPairs.map(f=>Math.abs(f.fixedHistoryCandidate-f.priorCandidate))) : null,
    changedFavourites:rows.filter((r,i)=>r.candidate!==null && prior.rows[i].candidate!==null &&
      Math.sign(r.candidate-0.5)!==Math.sign(prior.rows[i].candidate-0.5)).length,
    multiAccountAppearances,byEdition,pooled:pairedSummary(rows),decision:verdict(byEdition),
    previousWeighted:Object.fromEntries([...Object.entries(prior.byEdition),['all',prior.pooled]]
      .map(([id,m])=>[id,{correct:m.candidate.correct,brier:m.candidate.brier,logLoss:m.candidate.logLoss}]))};
  return {result,historySets:Object.fromEntries(historySets),rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra] = process.argv.slice(2);
  assert(out && !extra.length,'Expected new output path');
  const report = await compareCanonical();
  await writeFile(out,JSON.stringify(report)+'\n',{flag:'wx'});
  console.log(report.result.decision,report.result.pooled.paired,report.result.changedScores);
}
