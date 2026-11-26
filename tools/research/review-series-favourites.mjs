import assert from 'node:assert/strict';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';

export function favouriteBins(rows, probabilityKey) {
  const edges = [0.5, 0.6, 0.7, 0.8, 0.9, 1];
  return edges.slice(0,-1).map((lower,i) => {
    const upper = edges[i+1];
    const group = rows.filter(row => row[probabilityKey] >= lower && (upper === 1 || row[probabilityKey] < upper));
    const wins = group.filter(row => row.won).length;
    const mean = key => group.length ? group.reduce((sum,row) => sum + row[key],0) / group.length : null;
    return {lower,upper,n:group.length,wins,observed:group.length ? wins/group.length : null,
      meanSeries:mean('series'),meanElo:mean('elo')};
  });
}

export function reviewFavourites(samples) {
  assert.equal(new Set(samples.map(row => row.id)).size,samples.length,'duplicate series');
  const rows = [];
  for (const sample of samples) {
    assert(Number.isFinite(sample.difference) && typeof sample.teamAWon === 'boolean');
    if (sample.difference === 0) continue;
    const elo = eloLink(Math.abs(sample.difference));
    rows.push({edition:sample.edition,elo,series:seriesCandidateProbability(elo,3),
      won:(sample.difference > 0) === sample.teamAWon});
  }
  function summary(group) {
    return {n:group.length,wins:group.filter(row => row.won).length,
      bySeriesProbability:favouriteBins(group,'series'),byEloProbability:favouriteBins(group,'elo')};
  }
  return {format:'bo3-favourite-calibration-v1',purpose:'development_only',independent:false,deployable:false,
    ties:samples.length-rows.length,pooled:summary(rows),editions:Object.fromEntries(
      [...new Set(samples.map(row => row.edition))].map(edition => [edition,summary(rows.filter(row => row.edition === edition))]))};
}
