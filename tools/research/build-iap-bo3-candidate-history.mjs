import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync, gzipSync} from 'node:zlib';
import {AccountEvidenceSchema, CanonicalPlayerIdSchema, V1FeatureMapSchema} from '../../packages/contracts/dist/index.js';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {canonicalSides} from './bo3-canonical-elo-development.mjs';
import {pinned, sha} from './research-inputs.mjs';

const directory = '.tools/epl-monitor-preparation/';
const trialSha = 'f0ff976e6069474d04ead4464fa8cf85af14e96f3e4a588003b5b7862c6f641c';
const rosterSha = '9b939bdf33d6a8836d4b8cb221293fd44044d109208cb760f53101e0e62944db';
const incoming = ['156029808','861414087','494553157'];
const candidatePath = digest => directory + 'epl-bo3-history-candidate-' + digest + '.json.gz';
const packet = (kind,digest) => pinned(directory + kind + '-' + digest + '.json',digest);
const timeUs = value => String(BigInt(Date.parse(value)) * 1000n);
const members = map => [...map.teamA,...map.teamB];

export function extendTrialIdentities(parent, trial, accounts, scope, cutoffUs, retainedAccounts = []) {
  const {owners:previous,proofs:previousProofs} = verifiedLinks({evidence:parent});
  const additions = [], references = [];
  let lastId = parent.reduce((last,proof) => {
    const id = BigInt(proof.playerId);
    return id > last ? id : last;
  }, 0n);
  const selected = [...accounts,...retainedAccounts];
  assert.equal(new Set(selected).size,selected.length);
  const retained = new Set(retainedAccounts);
  for (const accountId of selected) {
    const keep = retained.has(accountId);
    if (keep) assert(previous.has(accountId), 'Retained Steam32 has no verified parent identity');
    else assert(!parent.some(proof=>proof.externalAccountId===accountId), 'Steam32 already exists in parent evidence');
    const rows = trial.filter(proof=>proof.externalAccountId===accountId);
    const sourceOwners = verifiedLinks({evidence:rows}).owners;
    const sourcePlayerId = sourceOwners.get(accountId);
    assert(sourcePlayerId && rows.every(proof=>proof.status==='verified' && proof.playerId===sourcePlayerId),
      'Trial account has conflicting or incomplete evidence');
    for (const row of rows) {
      for (const clock of [row.eventAt,row.knownAt,row.fetchedAt]) {
        if (clock !== null) assert(BigInt(timeUs(clock)) < cutoffUs);
      }
    }
    const playerId = keep ? previous.get(accountId) : CanonicalPlayerIdSchema.parse(String(++lastId));
    const evidence = keep ? [] : rows.map(({observationId,...row})=>({
      ...AccountEvidenceSchema.parse({...row,playerId}),observationId:'trial:' + scope + ':' + observationId,
    }));
    additions.push(...evidence);
    references.push({accountId,trialPlayerId:sourcePlayerId,candidatePlayerId:playerId,
      sourceObservationIds:rows.map(proof=>proof.observationId),
      candidateObservationIds:keep ? previousProofs.get(accountId) : evidence.map(proof=>proof.observationId)});
  }
  assert.equal(new Set(references.map(ref=>ref.trialPlayerId)).size,selected.length,
    'Trial accounts resolve to the same player');
  const proofIds = new Set(parent.map(proof=>proof.observationId));
  for (const proof of additions) {
    assert(!proofIds.has(proof.observationId), 'Trial observation ID already present');
    proofIds.add(proof.observationId);
  }
  const identities = [...parent,...additions];
  const {owners} = verifiedLinks({evidence:identities});
  assert.equal(owners.size,previous.size+accounts.length);
  for (const [account,player] of previous) assert.equal(owners.get(account),player);
  for (const ref of references) assert.equal(owners.get(ref.accountId),ref.candidatePlayerId);
  return {identities,owners,references};
}

export async function buildTrialCandidate({prefix,trialSha,parentMaps,addedSeries,addedMaps,accounts,retainedAccounts}) {
  const trial = await packet(prefix+'-bo3-history-trial',trialSha);
  assert.equal(trial.format,prefix+'-bo3-history-trial-v1');
  assert.equal(trial.database,'pc2_'+prefix.replaceAll('-','_')+'_history_trial');
  const [review,inputs,parentBytes] = await Promise.all([
    packet(prefix+'-bo3-history-review',trial.reviewSha),packet(prefix+'-trial-inputs',trial.inputSha),
    readFile(candidatePath(trial.candidateSha)),
  ]);
  assert.equal(sha(parentBytes),trial.candidateSha);
  assert.equal(inputs.reviewSha,trial.reviewSha);
  assert.equal(review.baseSha,trial.candidateSha);
  const parent = JSON.parse(gunzipSync(parentBytes));
  assert.equal(parent.format,'epl-bo3-history-candidate-v2');
  assert.equal(parent.usage,'future-window-preparation');
  assert.equal(parent.maps.length,parentMaps);
  const cutoffUs = BigInt(timeUs(trial.evidenceCutoff));
  assert(BigInt(timeUs(parent.evidenceCutoff)) < cutoffUs);
  const {identities,owners,references} = extendTrialIdentities(parent.identities,trial.identities,accounts,trialSha,cutoffUs,retainedAccounts);
  const seriesKeys = new Set(parent.maps.map(map=>map.seriesKey));
  const mapIds = new Set(parent.maps.map(map=>map.matchId));
  assert.equal(mapIds.size,parent.maps.length);
  const added = [], byLeague = new Map();
  const sourceMaps = new Map(inputs.files.map(file=>[file.matchId,file]));
  assert.equal(sourceMaps.size,addedMaps);
  for (const group of trial.series) {
    assert(!seriesKeys.has(group.seriesKey));
    seriesKeys.add(group.seriesKey);
    const audited = review.result.find(row=>'opendota:' + row.id === group.seriesKey);
    assert(audited?.complete && audited.slotsVerified && !audited.reserved && !audited.overlap);
    assert.deepEqual(group.maps.map(m=>m.matchId),audited.valveIds);
    assert([2,3].includes(group.maps.length));
    const graph = review.graphs[audited.league];
    const valveSeries = graph.rows.find(row=>String(row.series_id)===audited.id);
    assert.equal(valveSeries.series_type,1);
    assert.deepEqual(valveSeries.match_ids.map(String),audited.valveIds);
    const wins = new Map();
    let completed = 0;
    for (const row of group.maps) {
      const {matchId,outcome,slots,factClocks} = row;
      assert(!mapIds.has(matchId));
      mapIds.add(matchId);
      const sourceFile = sourceMaps.get(matchId);
      assert.equal(sourceFile.seriesKey,group.seriesKey);
      assert.equal(sourceFile.league,audited.league);
      const protocol = await packet(prefix+'-trial-map-' + matchId,sourceFile.sha256);
      const raw = JSON.parse(protocol.rawBody);
      assert.equal(sha(protocol.rawBody),protocol.source.payloadSha256);
      assert.equal(String(raw.match_id),matchId);
      assert.equal('opendota:' + raw.series_id,group.seriesKey);
      assert.equal(String(raw.leagueid),audited.league);
      assert.deepEqual([raw.radiant_team_id,raw.dire_team_id].sort(),[valveSeries.team_id_1,valveSeries.team_id_2].sort());
      assert.equal(outcome.status,'verified');
      assert.equal(outcome.matchId,matchId);
      assert.equal(outcome.teamAWon,raw.radiant_win);
      assert.equal(outcome.outcomeReceiptId,row.receiptId);
      assert.equal(outcome.sourceEvidence.receiptId,row.receiptId);
      assert.equal(outcome.sourceEvidence.payloadSha256,protocol.source.payloadSha256);
      assert.equal(outcome.sourceEvidence.receiptFetchedAt,protocol.source.fetchedAt);
      assert.equal(Date.parse(outcome.startedAt),raw.start_time*1000);
      assert.equal(Date.parse(outcome.completedAt),(raw.start_time+raw.duration)*1000);
      assert(raw.start_time >= completed && raw.duration > 0);
      completed = raw.start_time + raw.duration;
      assert(![...wins.values()].includes(2));
      const winner = raw.radiant_win ? raw.radiant_team_id : raw.dire_team_id;
      wins.set(winner,(wins.get(winner)??0)+1);
      assert.deepEqual(slots.map(slot=>[slot.slot,slot.account]),raw.players.map(p=>[p.player_slot,String(p.account_id)]).sort((a,b)=>a[0]-b[0]));
      assert.deepEqual(slots.map(slot=>slot.slot),[0,1,2,3,4,128,129,130,131,132]);
      assert.equal(new Set(slots.map(slot=>slot.player)).size,10);
      for (const slot of slots) {
        assert.equal(slot.side,slot.slot<128?'radiant':'dire');
        const reference = references.find(item=>item.accountId===slot.account);
        assert.equal(slot.player,reference?.trialPlayerId??owners.get(slot.account));
      }
      const sides = canonicalSides({
        teamA:slots.slice(0,5).map(slot=>({accountId:slot.account})),
        teamB:slots.slice(5).map(slot=>({accountId:slot.account})),
      },owners,true);
      assert(sides);
      for (const field of ['players','pro_classification','identity_resolution','radiant_win','series_id']) {
        assert(factClocks.some(fact=>fact.field===field),matchId + ': ' + field);
      }
      const map = V1FeatureMapSchema.parse({matchId,seriesKey:group.seriesKey,
        startedAtUs:timeUs(outcome.startedAt),completedAtUs:timeUs(outcome.completedAt),isPro:true,...sides,
        teamAWon:outcome.teamAWon,outcomeReceiptId:row.receiptId,payloadSha256:protocol.source.payloadSha256,
        fetchedAtUs:timeUs(protocol.source.fetchedAt),labelVerifiedAtUs:timeUs(outcome.labelVerifiedAt),factClocks});
      for (const clock of [map.completedAtUs,map.fetchedAtUs,map.labelVerifiedAtUs,
        ...factClocks.flatMap(fact=>[fact.eventAtUs,fact.knownAtUs,fact.fetchedAtUs,fact.recordedAtUs])]) {
        if (clock !== null) assert(BigInt(clock)<cutoffUs);
      }
      added.push(map);
    }
    assert.equal(Math.max(...wins.values()),2);
    const membership = byLeague.get(audited.league)??[];
    membership.push({seriesKey:group.seriesKey,matchIds:audited.valveIds});
    byLeague.set(audited.league,membership);
  }
  assert.equal(trial.series.length,addedSeries);
  assert.equal(added.length,addedMaps);
  const maps = [...parent.maps,...added];
  assert.equal(maps.length,parentMaps+addedMaps);
  assert.equal(mapIds.size,maps.length);
  const provenance = trial.selectionSha
    ? {selectionSha256:trial.selectionSha,profileSha256ByAccount:Object.fromEntries(trial.profiles.map(p=>[p.accountId,p.profileSha]))}
    : {profileSha256:trial.profileSha};
  const candidate = {...parent,evidenceCutoff:trial.evidenceCutoff,
    parent:{sha256:trial.candidateSha,evidenceCutoff:parent.evidenceCutoff,admittedMaps:parent.maps.length},
    supplements:[...parent.supplements,...[...byLeague].map(([leagueId,membership])=>({
      leagueId,receiptDatabase:trial.database,trialSha256:trialSha,reviewSha256:trial.reviewSha,
      reserveSha256:review.reserveSha,graphSha256:review.graphs[leagueId].payloadSha256,inputSha256:trial.inputSha,
      ...provenance,identities:references,membership,
    }))],identities,maps,
  };
  return {candidate,parent,added,references,trial};
}

export async function writeTrialCandidate(candidate,parent) {
  const bytes = gzipSync(Buffer.from(JSON.stringify(candidate)));
  const digest = sha(bytes);
  const path = candidatePath(digest);
  try {await writeFile(path,bytes,{flag:'wx'});} catch (error) {if (error.code!=='EEXIST') throw error;}
  const replayBytes = await readFile(path);
  assert.equal(sha(replayBytes),digest);
  const replay = JSON.parse(gunzipSync(replayBytes));
  assert.deepEqual(replay.maps.slice(0,parent.maps.length),parent.maps);
  assert.deepEqual(replay.identities.slice(0,parent.identities.length),parent.identities);
  assert.deepEqual(replay.r2,parent.r2);
  return {path,sha256:digest,maps:replay.maps.length};
}

async function build() {
  const {candidate,parent,added,references,trial} = await buildTrialCandidate({
    prefix:'iap',trialSha,parentMaps:1396,addedSeries:4,addedMaps:9,accounts:incoming,
  });
  const roster = await packet('epl-owner-reviewed-fives',rosterSha);
  const count = (rows,account) => rows.filter(map=>members(map).some(p=>p.accountId===account)).length;
  const team = roster.teams.find(item=>item.providerTeamId==='129891');
  const coverage = team.players.map(([providerPlayerId,account])=>({providerPlayerId,account,
    before:count(parent.maps,account),added:count(added,account),after:count(candidate.maps,account)}));
  assert.deepEqual(coverage,trial.coverage);
  assert(coverage.length===5&&coverage.every(p=>p.after>=5));
  for (const account of ['194979527','221532774']) assert.equal(count(candidate.maps,account),count(parent.maps,account));
  const output = await writeTrialCandidate(candidate,parent);
  console.log(JSON.stringify({...output,addedSeries:trial.series.length,coverage,
    identities:references.map(({accountId,trialPlayerId,candidatePlayerId})=>({accountId,trialPlayerId,candidatePlayerId}))},null,2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await build();
