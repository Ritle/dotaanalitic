import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned, sha} from './bo3-premier-details.mjs';

const sources = {
  form:['.tools/bo5-form-registry.json','260e0567f180c5710804114be347000e4bb44b31cb98dfbe266af4a5d09fae76'],
  stage:['.tools/s3-09-bo5-archive-stage-pooling.json','4c543a195a93307de5f5a3c81e88ea6c013162fb106d0b3a0733e3c85255b8b1'],
  bracket:['.tools/s3-09-bo5-bracket-gaps.json','c1d238e73ed7569269167ad3146ad2f5b7a67d661d25fee2691706ad1e04e2ed'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a']
};

export function compareFinal(form, stage, bracket, group) {
  assert(form.id === stage.series && bracket.series === form.id && group.providerSeriesId === form.id);
  assert(form.start === stage.start && group.bestOf === 5 && bracket.stage === stage.stage);
  assert(bracket.completedBeforeFinal && bracket.teamIdSource === 'opendota');
  const first = group.maps.toSorted((a,b) => a.startedAt.localeCompare(b.startedAt))[0];
  assert(first?.startedAt === form.start && group.maps.filter(m => m.startedAt === form.start).length === 1);
  assert(first.isPro && first.ingestState === 'accepted' && first.linkedProvider === 'opendota' &&
    first.linkedProviderSeriesId === form.id && first.externalLeague === form.league);
  const external = new Map([[first.radiant,first.externalRadiant], [first.dire,first.externalDire]]);
  const teams = {A:external.get(form.teamAId), B:external.get(form.teamBId)};
  assert.match(bracket.upper, /^[1-9]\d*$/);
  assert.match(bracket.lower, /^[1-9]\d*$/);
  assert(bracket.upper !== bracket.lower && external.size === 2);
  assert.deepEqual(Object.values(teams).sort(), [bracket.upper,bracket.lower].sort());
  assert(['A','B'].includes(form.winner) && teams[form.winner] === bracket.winner);
  assert.equal(stage.upperWon, bracket.upper === bracket.winner);
  assert(Number.isFinite(stage.byStage) && stage.byStage >= 0 && stage.byStage <= 1);
  assert(['A','B','tie',null].includes(form.playerFavorite));
  const formPick = teams[form.playerFavorite] ?? null;
  const bracketPick = stage.byStage === 0.5 ? null : stage.byStage > 0.5 ? bracket.upper : bracket.lower;
  return {series:form.id, edition:stage.edition, stage:stage.stage, start:form.start, firstMap:first.id,
    localTeams:{A:form.teamAId,B:form.teamBId}, externalTeams:teams, upper:bracket.upper, lower:bracket.lower,
    winner:bracket.winner, playerFavorite:form.playerFavorite, formPick, bracketPick, upperProbability:stage.byStage};
}

export function score(items, key) {
  const picks = items.filter(row => row[key] !== null);
  return {picks:picks.length, correct:picks.filter(row => row[key] === row.winner).length};
}

export function summarize(rows) {
  const both = rows.filter(row => row.formPick !== null && row.bracketPick !== null);
  const disagree = both.filter(row => row.formPick !== row.bracketPick);
  const lower = rows.filter(row => row.formPick === row.lower);
  const neutral = rows.filter(row => row.bracketPick === null);
  return {n:rows.length, form:score(rows,'formPick'), bracket:score(rows,'bracketPick'),
    paired:{n:both.length, form:score(both,'formPick'), bracket:score(both,'bracketPick')},
    disagree:{n:disagree.length, form:score(disagree,'formPick'), bracket:score(disagree,'bracketPick')},
    formLower:{...score(lower,'formPick'), wrong:lower.filter(row => row.winner !== row.lower).length},
    neutralBracket:{n:neutral.length, form:score(neutral,'formPick')}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output,...extra] = process.argv.slice(2);
  assert(output && !extra.length, 'expected a new output path');
  const [form,stage,bracket,corpus] = await Promise.all(Object.values(sources).map(pin => pinned(...pin)));
  assert([form,stage,bracket].every(source => source.independent === false && source.deployable === false));
  const forms = new Map(form.rows.map(row => [row.id,row]));
  assert.equal(forms.size, form.rows.length);
  const groups = corpus.plans.flatMap(plan => plan.groups);
  const rows = stage.rows.filter(row => forms.has(row.series)).map(row => {
    const routes = bracket.rows.filter(b => b.series === row.series);
    const series = groups.filter(g => g.providerSeriesId === row.series);
    assert(routes.length === 1 && series.length === 1);
    return compareFinal(forms.get(row.series), row, routes[0], series[0]);
  });
  assert(new Set(rows.map(row => row.series)).size === 14 && rows.length === 14);
  const main = rows.filter(row => row.stage === 'main');
  const qualifiers = rows.filter(row => row.stage === 'qualifier');
  assert(main.length === 10 && qualifiers.length === 4);
  const report = {format:'bo5-form-bracket-comparison-v1',registration:'f1f6f0e',independent:false,deployable:false,
    sources,lineupBasis:form.lineupBasis,historyAvailability:form.historyAvailability,
    all:summarize(rows), main:summarize(main), qualifiers:summarize(qualifiers), rows};
  const bytes = JSON.stringify(report,null,2) + '\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
