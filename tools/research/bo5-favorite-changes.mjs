import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {replayFinalForm} from './bo5-four-final-form.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';
import {score} from './bo5-form-bracket-comparison.mjs';

const fourPin = ['.tools/s3-09-bo5-four-final-form.json','b8ab7df714be43c968d0fbd5f8f6490c2453d764e3642d787743e3bbd35bc9d3'];
const alternatives = ['formPick','fivePick','bracketPick'];

export function compareToElo(rows) {
  const paired = {};
  for (const method of alternatives) {
    const sample = rows.filter(row => row.eloPick !== null && row[method] !== null);
    const changed = sample.filter(row => row[method] !== row.eloPick);
    paired[method] = {n:sample.length,elo:score(sample,'eloPick').correct,alternative:score(sample,method).correct,
      fixed:changed.filter(row => row[method] === row.winner).map(row => row.series),
      introduced:changed.filter(row => row.eloPick === row.winner).map(row => row.series)};
  }
  const methods = ['eloPick',...alternatives];
  const scores = sample => Object.fromEntries(methods.map(key => [key,score(sample,key)]));
  const common = rows.filter(row => methods.every(key => row[key] !== null));
  return {n:rows.length,all:scores(rows),common:{n:common.length,scores:scores(common)},paired};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output,...extra] = process.argv.slice(2);
  assert(output && !extra.length,'expected one new output path');
  const four = await pinned(...fourPin);
  const {rows,...inputs} = await replayFinalForm({includePrevious:true});
  const first = rows.filter(r => r.cohort === 'original14');
  const added = rows.filter(r => r.cohort === 'additional4');
  assert.deepEqual(added.map(({eloPick,cohort,...original}) => original),four.rows);
  assert(first.length === 14 && added.length === 4 && new Set(rows.map(r => r.series)).size === 18);
  assert(rows.every(row => ['main','qualifier'].includes(row.stage)));
  const previous = await pinned(...inputs.sources.previous14);
  const revisions = first.map(row => {
    const old = previous.rows.find(r => r.series === row.series);
    const picksChanged = alternatives.filter(key => old[key] !== row[key]);
    const oldFiveMaps = old.fiveMaps;
    const newFiveMaps = {A:row.teamA.five.mapIds.length,B:row.teamB.five.mapIds.length};
    return {series:row.series,picksChanged,oldFiveMaps,newFiveMaps};
  });
  const report = {format:'bo5-favorite-changes-v1',registration:'c79183f',independent:false,deployable:false,
    ...inputs,sources:{...inputs.sources,four:fourPin},all:compareToElo(rows),original14:compareToElo(first),
    additional4:compareToElo(added),main:compareToElo(rows.filter(r => r.stage === 'main')),
    qualifiers:compareToElo(rows.filter(r => r.stage === 'qualifier')),revisions,rows};
  const bytes = JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
