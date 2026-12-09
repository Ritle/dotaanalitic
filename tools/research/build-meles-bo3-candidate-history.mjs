import assert from 'node:assert/strict';
import {buildTrialCandidate, writeTrialCandidate} from './build-iap-bo3-candidate-history.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {pinned} from './research-inputs.mjs';

const directory = '.tools/epl-monitor-preparation/';
const trialSha = 'a57d90dad027f28ae1dbc109347c1fd772cdd1a938e8502570a6c482221d0eea';
const selectionSha = '3d1c0df872de9b5084f9c4fdf871a9c73fa51d8e234d0e69082f9c4ab5c947d6';
const selection = await pinned(directory+'meles-bo3-trial-selection-'+selectionSha+'.json',selectionSha);
assert.equal(selection.format,'meles-bo3-trial-selection-v1');
const meLes = '148180390';
const accounts = selection.profiles.map(profile=>profile.accountId);
assert.equal(accounts.length,4);
const {candidate,parent,added,references,trial} = await buildTrialCandidate({
  prefix:'meles',trialSha,parentMaps:1405,addedSeries:1,addedMaps:3,accounts,retainedAccounts:[meLes],
});
assert.equal(trial.candidateSha,selection.baseSha);
assert.equal(trial.selectionSha,selectionSha);
assert.equal(trial.reviewSha,selection.auditSha);
assert.equal(trial.series[0].seriesKey,selection.seriesKey);
assert.deepEqual(added.map(map=>map.matchId),selection.maps);
for (const profile of selection.profiles) {
  const found = trial.profiles.find(row=>row.accountId===profile.accountId);
  assert.equal(found.profileSha,profile.profileSha);
}

// Numeric accounts independently reviewed against the opening protocols, in docs/EPL_STRATZ_REVIEW_20261209.md.
const lineup = [
  {name:'Palantimos',account:'116881520'},
  {name:'Ponlo',account:'193884241'},
  {name:'meLes',account:meLes},
  {name:'Mo13ei',account:'106755427'},
  {name:'Nande',account:'171097887'},
];
const previous = verifiedLinks({evidence:parent.identities}).owners;
const {owners} = verifiedLinks({evidence:candidate.identities});
assert.equal(owners.get(meLes),previous.get(meLes));
assert.equal(candidate.identities.length-parent.identities.length,4);
assert.equal(new Set(lineup.map(p=>owners.get(p.account))).size,5);
assert(lineup.every(p=>owners.has(p.account)));
const count = (rows,account) => rows.filter(map=>[...map.teamA,...map.teamB].some(p=>p.accountId===account)).length;
const coverage = lineup.map(({name,account})=>({name,account,
  before:count(parent.maps,account),added:count(added,account),after:count(candidate.maps,account)}));
const meLesCoverage = coverage.find(p=>p.account===meLes);
const {name:_,...totals} = meLesCoverage;
assert.deepEqual(totals,trial.coverage);
assert.equal(meLesCoverage.after,5);
assert(coverage.every(p=>p.after>=5));
for (const account of ['194979527','221532774']) assert.equal(count(candidate.maps,account),count(parent.maps,account));

const output = await writeTrialCandidate(candidate,parent);
console.log(JSON.stringify({...output,addedSeries:trial.series.length,coverage,
  identities:references.map(({accountId,trialPlayerId,candidatePlayerId})=>({accountId,trialPlayerId,candidatePlayerId}))},null,2));
