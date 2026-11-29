import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './bo3-premier-details.mjs';
import {favorite} from './bo5-recent-form.mjs';
import {score} from './bo5-form-bracket-comparison.mjs';

const parent = ['.tools/s3-09-bo5-form-bracket-comparison.json',
  '77ee7d41d16d6ee66c8a5991ca75125438d3871fad46be21b347964101855eb4'];
const methods = ['fivePick','formPick','bracketPick'];

export function attachFive(row, form) {
  assert(row.series === form.id && row.start === form.start);
  assert.deepEqual(row.localTeams, {A:form.teamAId,B:form.teamBId});
  assert.equal(row.winner, row.externalTeams[form.winner]);
  assert.equal(row.playerFavorite, form.playerFavorite);
  const a = form.teamA.five, b = form.teamB.five;
  for (const side of [a,b]) {
    assert.equal(new Set(side.mapIds).size, side.mapIds.length);
    assert(side.mapIds.length ? Number.isFinite(side.score) : side.score === null);
  }
  assert.equal(form.fiveFavorite, favorite(a.score,b.score));
  return {...row, fiveFavorite:form.fiveFavorite, fivePick:row.externalTeams[form.fiveFavorite] ?? null,
    fiveMaps:{A:a.mapIds.length,B:b.mapIds.length}};
}

export function compare(rows) {
  const shared = rows.filter(row => methods.every(key => row[key] !== null));
  function scores(sample) {
    return Object.fromEntries(methods.map(key => {
      const lower = sample.filter(row => row[key] === row.lower);
      const correctLower = lower.filter(row => row.winner === row.lower).length;
      return [key, {...score(sample,key), correctLower, wrongLower:lower.length - correctLower}];
    }));
  }
  return {n:rows.length, all:scores(rows), shared:{n:shared.length, scores:scores(shared)},
    missingFive:rows.filter(row => row.fiveFavorite === null).map(row => row.series),
    tiedFive:rows.filter(row => row.fiveFavorite === 'tie').map(row => row.series)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output,...extra] = process.argv.slice(2);
  assert(output && !extra.length, 'expected one new output path');
  const base = await pinned(...parent);
  const form = await pinned(...base.sources.form);
  assert(base.format === 'bo5-form-bracket-comparison-v1' && form.format === 'bo5-recent-form-v1');
  assert([base,form].every(report => report.independent === false && report.deployable === false));
  const byId = new Map(form.rows.map(row => [row.id,row]));
  assert.equal(byId.size, form.rows.length);
  assert(base.rows.length === 14 && new Set(base.rows.map(row => row.series)).size === 14);
  const rows = base.rows.map(row => attachFive(row,byId.get(row.series)));
  const report = {format:'bo5-exact-five-bracket-v1', registration:'26b9a6a', independent:false, deployable:false,
    sources:{parent,form:base.sources.form}, lineupBasis:base.lineupBasis, historyAvailability:base.historyAvailability,
    all:compare(rows), main:compare(rows.filter(row => row.stage === 'main')),
    qualifiers:compare(rows.filter(row => row.stage === 'qualifier')), rows};
  const bytes = JSON.stringify(report,null,2) + '\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
