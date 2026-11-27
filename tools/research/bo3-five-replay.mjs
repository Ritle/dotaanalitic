import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {archive, featureSnapshotReader} from './bo3-development-recency.mjs';
import {pinned, sha} from './bo3-premier-details.mjs';
import {compareCoverage} from './bo3-premier-replay.mjs';
import {evidenceMicros, replayRolling} from './bo3-rolling-core.mjs';

const root = 'docs/evidence/s3-09-';
const baselineHash = '9f221676fe1f813e5c79b66c10934968fb903ccabd33195979df989ab93579ea';
const auditHash = '435349da9da278d2369b46037cc1a8820caf930a71ffdd64f898e3d196f7b845';
const cmpId = (a,b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
const slots = [0,1,2,3,4,128,129,130,131,132];

export function openingScenario(map, identities) {
  assert(map.isPro && map.ingestState === 'accepted' && map.outcome.status === 'verified');
  assert.equal(map.matchId,map.outcome.matchId);
  const ordered = map.players.toSorted((a,b)=>a.playerSlot-b.playerSlot);
  assert.deepEqual(ordered,map.receiptPlayers.toSorted((a,b)=>a.playerSlot-b.playerSlot));
  assert.deepEqual(ordered.map(p=>p.playerSlot),slots);
  const members = ordered.map(({sourceAccountId:accountId})=>{
    const verified = identities.filter(i=>i.provider === 'opendota' && i.externalAccountId === accountId && i.status === 'verified');
    const ids = [...new Set(verified.map(i=>i.playerId))];
    assert.equal(ids.length,1,'ambiguous or missing historical player identity');
    return {playerId:ids[0],accountId};
  });
  assert.equal(new Set(members.map(p=>p.playerId)).size,10);
  const [radiant,dire] = [members.slice(0,5),members.slice(5)];
  const teamIds = [map.radiantTeamId,map.direTeamId].sort(cmpId);
  assert.notEqual(teamIds[0],teamIds[1]);
  const aRadiant = map.radiantTeamId === teamIds[0];
  return {teamIds,aRadiant,scenario:{schemaVersion:1,targetMatchId:map.matchId,cutoffAtUs:map.startedAtUs,
    teamA:aRadiant?radiant:dire,teamB:aRadiant?dire:radiant,
    lineup:{basis:'actual_lineup_reconstructed',source:'verified-map-receipt:'+map.outcome.outcomeReceiptId,
      selectedAtUs:evidenceMicros(map.outcome.sourceEvidence.receiptFetchedAt).toString(),
      revision:sha(JSON.stringify([map.matchId,radiant,dire]))}}};
}

export function seriesWinner(maps, teamIds) {
  assert([2,3].includes(maps.length));
  const wins = [0,0];
  let end = 0n;
  for (const m of maps) {
    assert(m.isPro === true && m.outcome.status === 'verified' && typeof m.radiantWin === 'boolean');
    assert.equal(typeof m.outcome.teamAWon,'boolean');
    assert.equal(m.outcome.matchId,m.matchId);
    assert.equal(m.outcome.dataRevision,m.dataRevision);
    assert.deepEqual([m.radiantTeamId,m.direTeamId].sort(cmpId),teamIds);
    assert.deepEqual([m.outcome.teamAId,m.outcome.teamBId].sort(cmpId),teamIds);
    assert(BigInt(m.startedAtUs) >= end && BigInt(m.endedAtUs) > BigInt(m.startedAtUs));
    assert(Math.max(...wins) < 2,'map after decisive win');
    const winner = m.radiantWin ? m.radiantTeamId : m.direTeamId;
    assert.equal(winner,m.outcome.teamAWon ? m.outcome.teamAId : m.outcome.teamBId);
    wins[teamIds.indexOf(winner)]++;
    end = BigInt(m.endedAtUs);
  }
  assert.equal(Math.max(...wins),2,'incomplete BO3');
  return wins[0] === 2;
}

export async function evaluate(inspectBackground, inspectRatings) {
  const baseline = await pinned(root+'bo3-premier-replay.json',baselineHash);
  const audit = await pinned(root+'bo3-six-source-audit.json',auditHash);
  const rolling = await pinned(root+'bo3-rolling-development.json',baseline.baselineSha256);
  const reference = await pinned(...rolling.inputs.reference);
  const raw = await pinned(...rolling.inputs.expanded);
  const history = archive(raw);
  const premierBytes = await readFile(root+'bo3-premier-inventory.json.gz');
  assert.equal(sha(premierBytes),baseline.additionalInventorySha256);
  const aprilInventory = JSON.parse(gunzipSync(premierBytes));
  const premier = prepareReleaseHistory(aprilInventory).history;
  const identities = inspectBackground ? [...raw.source.identities,...aprilInventory.source.identities] : null;
  const readPremier = createV1FeatureBuilder(premier);
  const editions = Object.keys(baseline.editions);
  const originals = await pinned(...rolling.inputs.original);
  const excluded = new Set([...originals.metadata,...raw.metadata].filter(m=>editions.includes(m.leagueId)).map(m=>m.matchId));
  for (const row of reference.series) for (const id of row.mapIds) excluded.add(id);
  for (const row of audit.rows) for (const {mapId} of row.uncounted) excluded.add(mapId);
  const readBase = featureSnapshotReader(history,excluded);
  const byId = new Map(raw.source.candidates.map(m=>[m.matchId,m]));
  const meta = new Map(raw.metadata.map(m=>[m.matchId,m]));
  const reviewed = new Map(audit.rows.map(r=>[r.seriesId,r]));
  const source = new Map(reference.series.map(r=>[r.localSeriesId,r]));
  const schedule = await pinned(root+'bo3-six-pandascore.json',audit.hashes.panda);
  // For the recovered series PandaScore is a required witness. Its capture is a lower
  // bound on the time of the complete evidence bundle, sufficient for this frozen replay.
  const confirmations = [...rolling.eligibleGroups.map(g=>({edition:g.edition,at:BigInt(g.confirmedUs)})),
    ...audit.rows.filter(r=>r.sourceComplete).map(r=>({edition:r.edition,
      at:evidenceMicros(schedule.rows.find(m=>m.id===r.pandaId).fetchedAt)}))];
  const rows = [];
  for (const old of baseline.rows) {
    const {edition,seriesId,nodeId} = old, review = reviewed.get(seriesId), prior = source.get(seriesId);
    assert.equal(prior.edition,edition);
    assert.equal(prior.nodeId,nodeId);
    assert.equal(old.after === null,Boolean(review));
    if (review && !review.sourceComplete) {
      rows.push({edition,seriesId,nodeId,before:null,after:null,reasons:['MISSING_COUNTED_MAP'],missing:review.missing});
      continue;
    }
    const ids = review ? review.countedMapIds : prior.mapIds;
    assert(ids.every(id=>excluded.has(id) && meta.get(id)?.leagueId===edition));
    const maps = ids.map(id=>byId.get(id)).sort((a,b)=>cmpId(a.startedAtUs,b.startedAtUs));
    const opening = maps[0], {teamIds,aRadiant,scenario} = openingScenario(opening,raw.source.identities);
    const target = {...scenario,seriesKey:'opendota:'+seriesId,mapIds:ids};
    assert(confirmations.filter(g=>g.edition===edition).every(g=>g.at>=BigInt(target.cutoffAtUs)),
      'earlier documented tournament updates require release-time replay');
    const base = readBase(scenario), april = readPremier(scenario);
    const background = base.history.usedMatchIds.map(id=>history.byId.get(id));
    const allowedApril = new Set(april.history.usedMatchIds);
    const added = premier.maps.filter(m=>allowedApril.has(m.matchId));
    assert.deepEqual(added.map(m=>m.matchId).sort(),baseline.additionalMaps.toSorted());
    const used = [...background,...added];
    assert(used.every(m=>!excluded.has(m.matchId)));
    const observe = inspectRatings && ((a, b) => inspectRatings(seriesId, a, b));
    const estimate = replayRolling(used, [], target, base.reasons, 'per_map', undefined, observe);
    const after = estimate.difference === null ? null : eloLink(estimate.difference);
    if (inspectBackground) inspectBackground({seriesId,target,used,reasons:base.reasons,after,identities});
    const teamAWon = seriesWinner(maps,teamIds);
    const row = {edition,seriesId,nodeId,openingMapId:opening.matchId,cutoffAtUs:scenario.cutoffAtUs,
      teamIds,teamAWon,before:old.after,after,minimumPlayerMaps:estimate.minimumPlayerMaps,
      historyMaps:used.length,historySha256:sha(JSON.stringify(used.map(m=>m.matchId).sort(cmpId))),
      reasons:estimate.reasons};
    if (review) {
      const m = meta.get(opening.matchId);
      const a = review.valveTeamIds.indexOf(aRadiant ? m.radiantProviderTeamId : m.direProviderTeamId);
      assert(a===0 || a===1);
      assert.equal(teamAWon,review.score[a]===2);
      row.names = [review.teams[a],review.teams[1-a]];
      row.countedMapIds = ids;
    } else {
      assert.equal(old.teamAWon,teamAWon);
      assert.equal(old.minimumPlayerMaps,estimate.minimumPlayerMaps);
      assert.equal(old.after,after,'old Elo replay mismatch '+seriesId);
    }
    rows.push(row);
  }
  const pooled = compareCoverage(rows);
  assert.equal(pooled.played,144);
  assert.equal(pooled.pairedBefore.n,138);
  assert.deepEqual(pooled.lost,[]);
  assert.equal(rows.filter(r=>r.names).length,5);
  return {format:'bo3-five-replay-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'9caf067',baselineSha256:baselineHash,auditSha256:auditHash,availability:baseline.availability,
    documentedTournamentUpdates:0,pooled,editions:Object.fromEntries(editions.map(e=>[e,compareCoverage(rows.filter(r=>r.edition===e))])),rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra] = process.argv.slice(2);
  assert(out && !extra.length);
  const result = await evaluate();
  await writeFile(out,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(result.pooled);
}
