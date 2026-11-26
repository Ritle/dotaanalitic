import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';

test('published tournament and pooled totals can be reproduced from the individual BO3 series',()=>{
  const report=JSON.parse(readFileSync(new URL('../../docs/evidence/s3-09-calibration-replication.json',import.meta.url)));
  assert.deepEqual(Object.keys(report.editions),['19696','19719','19785']);
  assert.equal(new Set(report.series.flatMap(s=>s.mapIds)).size,report.series.flatMap(s=>s.mapIds).length);
  for(const [edition,total] of [...Object.entries(report.editions),[null,report.pooled]]){
    const played=report.series.filter(s=>edition===null||s.edition===edition);
    const scored=played.filter(s=>Number.isFinite(s.difference));
    const favourites=scored.filter(s=>s.difference!==0);
    const band=favourites.map(s=>{
      const elo=eloLink(Math.abs(s.difference));
      return {elo,probability:seriesCandidateProbability(elo,3),win:(s.difference>0)===s.teamAWon};
    }).filter(s=>s.probability>=0.60 && s.probability<0.90);
    const wins=band.filter(s=>s.win).length;
    assert.deepEqual([played.length,scored.length,favourites.length,band.length,wins],
      [total.played,total.scored,total.withFavourite,total.n,total.wins]);
    assert(scored.every(s=>s.reasons.length===0&&typeof s.teamAWon==='boolean'));
    assert(played.every(s=>scored.includes(s)||s.reasons.length>0));
    assert.equal(total.observed,band.length?wins/band.length:null);
    for(const [key,mean] of [['elo',total.meanElo],['probability',total.meanSeries]]){
      if(band.length) assert(Math.abs(band.reduce((sum,s)=>sum+s[key],0)/band.length-mean)<1e-12);
      else assert.equal(mean,null);
    }
  }
});
