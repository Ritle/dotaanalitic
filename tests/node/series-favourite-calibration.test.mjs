import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {favouriteBins,reviewFavourites} from '../../tools/research/review-series-favourites.mjs';

test('confidence refers to the favourite on either side, with even matches recorded separately', () => {
  const samples = [
    {id:'1',edition:'a',difference:80,teamAWon:true},
    {id:'2',edition:'a',difference:-80,teamAWon:false},
    {id:'3',edition:'b',difference:0,teamAWon:true}
  ];
  const result = reviewFavourites(samples);
  assert.equal(result.ties,1);
  assert.equal(result.pooled.n,2);
  assert.equal(result.pooled.wins,2);
  assert.equal(result.editions.b.n,0);
  const bin = result.pooled.bySeriesProbability.find(row => row.n);
  assert(bin.meanSeries > bin.meanElo);
  assert.equal(bin.observed,1);
  assert.throws(() => reviewFavourites([samples[0],samples[0]]),/duplicate series/);
});

test('exact decile boundaries count once and the comparator uses the same series in each row', () => {
  const rows = [{series:0.6,elo:0.55,won:false},{series:1,elo:1,won:true}];
  const bins = favouriteBins(rows,'series');
  assert.deepEqual(bins.map(b => b.n),[0,1,0,0,1]);
  assert.equal(bins[0].observed,null);
  assert.equal(bins[1].meanElo,0.55);
  assert.equal(bins[1].observed,0);
  assert.deepEqual(favouriteBins(rows,'elo').map(b => b.n),[1,0,0,0,1]);
});

test('both favourite calibrations reproduce the four frozen event denominators and winner counts', async () => {
  const read = async name => JSON.parse(await readFile(new URL('../../docs/evidence/' + name,import.meta.url)));
  const report = await read('s3-09-favourite-calibration.json');
  const wallachia = await read('s3-09-wallachia-development-evaluation.json');
  const dreamLeague = await read('s3-09-series-development-evaluation.json');
  const expected = Object.fromEntries(wallachia.editions.map(e => [e.edition,e.models.series]));
  expected.DL25 = dreamLeague.result.byFormat[3].models.series;
  assert.deepEqual(Object.keys(report.editions).sort(),Object.keys(expected).sort());
  for (const [id,group] of Object.entries(report.editions)) {
    for (const bins of [group.byEloProbability,group.bySeriesProbability]) {
      assert.equal(bins.reduce((n,b) => n+b.n,0),expected[id].accuracyN);
      assert.equal(bins.reduce((n,b) => n+b.wins,0),expected[id].correct);
    }
  }
  assert.deepEqual([report.ties,report.pooled.wins,report.pooled.n],[0,85,141]);
});
