import assert from 'node:assert/strict';
import test from 'node:test';
import {calibration,directBo5,joinedInputs} from '../../tools/research/series-form-calibration.mjs';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';

const row=(id,p,elo,form,winner)=>({id,probabilityA:p,eloFavorite:elo,playerFavorite:form,winner});

test('orients wins to the Elo favorite on either side and includes each threshold in the upper bin',()=>{
  const rows=[row('1',0.55,'A','B','A'),row('2',0.35,'B','B','A'),row('3',0.75,'A','A','A'),
    row('4',1,'A','B','B'),row('5',0.5,'tie','B','A'),row('6',0.6,'A',null,'B')];
  const s=calibration(rows);
  assert.equal(s.excluded,2);
  assert.deepEqual(s.bins.map(b=>[b.agree.n,b.disagree.n]),[[0,0],[0,1],[1,0],[1,1]]);
  assert.equal(s.bins[2].agree.wins,0);
  assert.equal(s.bins[2].agree.overconfidence,0.65);
  assert.equal(s.bins[1].disagree.wins,1);
  assert.equal(s.bins[1].disagree.brier,(1-0.55)**2);
  assert.equal(s.bins[0].agree.brier,null);
  assert.equal(s.standardized.commonN,2);
  assert.throws(()=>calibration([rows[0],rows[0]]),/duplicate/);
  assert.throws(()=>calibration([{...rows[1],eloFavorite:'A'}]),/orientation/);
});

test('uses pooled stratum weights for both groups and returns null without common support',()=>{
  const rows=[row('a',0.52,'A','A','B'),row('b',0.53,'A','B','A'),row('c',0.54,'A','B','A'),
    row('d',0.8,'A','A','A'),row('e',0.9,'A','B','B')];
  const s=calibration(rows).standardized;
  assert.equal(s.commonN,5);
  assert.equal(s.agree.winRate,2/5);
  assert.equal(s.disagree.winRate,3/5);
  assert.equal(calibration(rows.slice(0,1)).standardized.agree.winRate,null);
});

test('recovers the direct fixed Elo estimate from the published BO5 transformation',()=>{
  for(const p of [0,0.22,0.49,0.5,0.61,0.8,1])
    assert(Math.abs(directBo5(seriesCandidateProbability(p,5))-p)<1e-12);
  assert.throws(()=>directBo5(null));
});

test('rejects a changed BO5 orientation or label when joining the frozen parents',()=>{
  const f={id:'5',league:'7',teamAId:'11',teamBId:'12',start:'some-start',winner:'A',eloFavorite:'B',playerFavorite:'A'};
  const e={...f,teamAWon:true,researchSeriesProbability:0.4};
  const sources={bo3Form:{parentSha:'c4db0ad833213b65e3c8c4b5d8e16e78628b54091e2387c7750ba600b2afbf02',rows:[]},
    bo3Elo:{rows:[]},bo5Form:{parentSha:'c488d9a580aa115ade8cfe680143386d6ff7392413b294c1d175d3f240218f61',rows:[f]},
    bo5Elo:{finals:[e]}};
  assert.equal(joinedInputs(sources).bo5[0].id,'5');
  for(const change of [{teamAId:'12',teamBId:'11'},{teamAWon:false},{id:'6'}])
    assert.throws(()=>joinedInputs({...sources,bo5Elo:{finals:[{...e,...change}]}}));
});
