import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';
import {prepareReconciled, reportReconciled} from './bo5-reconciled-replay.mjs';
import {verifiedHistoryGroups} from './bo5-history-replay.mjs';
import {recentForm} from './bo5-recent-form.mjs';
import {compare} from './bo5-exact-five-bracket.mjs';

const ids = ['1048811','1056186','1093773','1106316'];
const pins = {
  history:['.tools/s3-09-bo5-history-replay.json','bf1d9645f3c8d2686bb84a6820e99a174ed73321bfcf3d491af7d699f8eeb90a'],
  admission:['.tools/bo5-history-results-gate.json','a9a3dfb454fa9f2c0c6048d6c32fc57901b88bf3b8fc9b34ce6c2aa1aad2b2e2'],
  bracket:['.tools/s3-09-bo5-bracket-gaps.json','c1d238e73ed7569269167ad3146ad2f5b7a67d661d25fee2691706ad1e04e2ed'],
  stage:['.tools/s3-09-bo5-archive-stage-pooling.json','4c543a195a93307de5f5a3c81e88ea6c013162fb106d0b3a0733e3c85255b8b1'],
  previous14:['.tools/s3-09-bo5-exact-five-bracket.json','f9442fdd57a99e71a13538691870f0c1edbd354e4f729177f46a2c8bf467dbf6']
};
function one(rows) {
  assert.equal(rows.length,1,'expected one frozen record');
  return rows[0];
}

export function alignForm(target, signals, bracket, stage) {
  assert(target.id === bracket.series && target.id === stage.series && target.start === stage.start);
  assert(bracket.teamIdSource === 'opendota' && bracket.completedBeforeFinal && bracket.stage === stage.stage);
  const teams = {A:target.teamAId, B:target.teamBId};
  assert(teams.A !== teams.B);
  assert.deepEqual(Object.values(teams).sort(), [bracket.upper,bracket.lower].sort());
  assert.equal(bracket.winner,target.teamAWon ? teams.A : teams.B);
  assert.equal(stage.upperWon,bracket.winner === bracket.upper);
  const probability = stage.byStage;
  assert(Number.isFinite(probability) && probability >= 0 && probability <= 1);
  assert([signals.playerFavorite,signals.fiveFavorite].every(pick => ['A','B','tie',null].includes(pick)));
  const bracketPick = probability === 0.5 ? null : probability > 0.5 ? bracket.upper : bracket.lower;
  return {series:target.id, edition:stage.edition, stage:stage.stage, start:target.start, firstMap:target.firstMap,
    externalTeams:teams, upper:bracket.upper, lower:bracket.lower, winner:bracket.winner,
    ...signals, formPick:teams[signals.playerFavorite] ?? null, fivePick:teams[signals.fiveFavorite] ?? null,
    bracketPick, upperProbability:probability, minimumPlayerMaps:target.minimum};
}

export async function replayFinalForm({includePrevious = false} = {}) {
  const [history,gate,brackets,stages,previous] = await Promise.all(Object.values(pins).map(pin => pinned(...pin)));
  assert([history,brackets,stages,previous].every(r => r.independent === false && r.deployable === false));
  assert(previous.rows.length === 14 && previous.rows.every(r => !ids.includes(r.series)));
  assert.equal(history.gateSha,pins.admission[1]);
  const shortfall = await pinned(...history.inputs.shortfall);
  assert.deepEqual(shortfall.inputs.metadata,history.inputs.metadata);
  const prepared = await prepareReconciled();
  const {groups,groupResults,reservationSha} = await verifiedHistoryGroups(prepared,gate,history.gateSha,history.inputs.outcomes,shortfall);
  assert.deepEqual(groupResults,history.groupResults);
  assert.equal(reservationSha,history.reservationSha);
  const prior = new Map(previous.rows.map(row => [row.series,row]));
  assert.equal(prior.size,14);
  const selected = includePrevious ? [...prior.keys(),...ids] : ids;
  const targets = selected.map(id => one(prepared.targets.filter(t => t.id === id)));
  const forms = new Map();
  // Keep the exclusions of the entire corpus when selecting a subset.
  const replay = reportReconciled({...prepared,targets},groups,target => {
    const observer = recentForm(target);
    forms.set(target.id,observer);
    return observer.observe;
  });
  const rows = replay.rows.map(target => {
    const frozen = one(history.rows.filter(r => r.id === target.id));
    assert.deepEqual(target,frozen,'Elo, roster references or historical map selection changed');
    assert(Number.isFinite(target.probability));
    const signals = forms.get(target.id).finish();
    const players = [...signals.teamA.players,...signals.teamB.players];
    assert.equal(new Set(players.map(p => p.account)).size,10);
    assert.equal(Math.min(...players.map(p => p.mapIds.length)),Math.min(20,target.minimum));
    const old = prior.get(target.id);
    if (old) {
      assert.deepEqual(old.localTeams,{A:target.teamAId,B:target.teamBId});
      assert(old.firstMap === target.firstMap && old.start === target.start);
    }
    const external = old ? {...target,teamAId:old.externalTeams.A,teamBId:old.externalTeams.B} : target;
    const row = alignForm(external,signals,one(brackets.rows.filter(r => r.series === target.id)),
      one(stages.rows.filter(r => r.series === target.id)));
    if (!includePrevious) return row;
    if (old) assert(old.winner === row.winner && old.bracketPick === row.bracketPick);
    const eloPick = target.probability === 0.5 ? null : target.probability > 0.5 ? row.externalTeams.A : row.externalTeams.B;
    return {...row,eloPick,cohort:old ? 'original14' : 'additional4'};
  });
  const {outcomes:historyOutcomes,...historyInputs} = history.inputs;
  const sources = {...pins,...historyInputs,historyOutcomes,...replay.inputs};
  return {sources, inventoryMultipart:'aaa543281cd1d473562bb2d9217fe94920d815a261f924aeef2609e1a24865c9',
    lineupBasis:history.lineupBasis, availability:history.availability,rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output,...extra] = process.argv.slice(2);
  assert(output && !extra.length,'expected a new output path');
  const {rows,...inputs} = await replayFinalForm();
  const bytes = JSON.stringify({format:'bo5-four-final-form-v1',registration:'342bfdc',independent:false,
    deployable:false,...inputs,results:compare(rows),rows},null,2) + '\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
