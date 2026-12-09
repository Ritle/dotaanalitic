import assert from 'node:assert/strict';
import {buildTrialCandidate, writeTrialCandidate} from './build-iap-bo3-candidate-history.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {pinned} from './research-inputs.mjs';

const directory = '.tools/epl-monitor-preparation/';
const trialSha = '13e99815a01dcffb1cf982e9b3787223bb811812d308f2ad6416fd7d284015fd';
const selectionSha = '67331d28fe16b1b9c710d07fac2f3bb498660f05f980f50965ab0017d0e31ad3';
const selection = await pinned(directory+'red-john-bo3-trial-selection-'+selectionSha+'.json',selectionSha);
assert.equal(selection.format,'red-john-bo3-trial-selection-v1');
const accounts = selection.profiles.map(profile=>profile.accountId);
assert.equal(accounts.length,16);
assert(!accounts.includes('447424247'));

const {candidate,parent,added,references,trial} = await buildTrialCandidate({
  prefix:'red-john',trialSha,parentMaps:1408,addedSeries:4,addedMaps:10,accounts,
});
assert.equal(trial.candidateSha,selection.baseSha);
assert.equal(trial.selectionSha,selectionSha);
assert.equal(trial.reviewSha,selection.auditSha);
assert.equal(trial.inputSha,selection.inputSha);
assert.deepEqual(trial.series.map(series=>({seriesKey:series.seriesKey,maps:series.maps.map(map=>map.matchId)})),
  selection.groups.map(({seriesKey,maps})=>({seriesKey,maps})));
assert.deepEqual(trial.profiles.map(({accountId,profileSha})=>({accountId,profileSha})),
  selection.profiles.map(({accountId,profileSha})=>({accountId,profileSha})));
assert.equal(candidate.identities.length-parent.identities.length,16);

// These accounts were reviewed against actual map protocols. A current Red John lineup is a separate decision.
const reviewed = [
  {name:'Delight',account:'1114792376'},
  {name:'Panda',account:'196481318'},
  {name:'johnnupro',account:'891566317'},
  {name:'aloegarten',account:'184455528'},
  {name:'zuyzyan',account:'402285018'},
];
const {owners} = verifiedLinks({evidence:candidate.identities});
assert(reviewed.every(p=>owners.has(p.account)));
assert.equal(new Set(reviewed.map(p=>owners.get(p.account))).size,5);
const count = (rows,account) => rows.filter(map=>[...map.teamA,...map.teamB].some(p=>p.accountId===account)).length;
const coverage = reviewed.map(({name,account})=>({name,account,
  before:count(parent.maps,account),added:count(added,account),after:count(candidate.maps,account)}));
const reviewCounts = new Map(coverage.map(({name,...entry})=>[entry.account,entry]));
for (const player of trial.coverage) assert.deepEqual(reviewCounts.get(player.account),player);
assert(coverage.every(p=>p.after>=5));

const output = await writeTrialCandidate(candidate,parent);
console.log(JSON.stringify({...output,addedSeries:trial.series.length,addedIdentities:references.length,coverage},null,2));
