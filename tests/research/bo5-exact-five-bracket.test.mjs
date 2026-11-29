import assert from 'node:assert/strict';
import test from 'node:test';
import {attachFive,compare} from '../../tools/research/bo5-exact-five-bracket.mjs';

const base = {series:'1', start:'2020-06-21T11:00:00.000Z', localTeams:{A:'12',B:'20'},
  externalTeams:{A:'888',B:'777'}, upper:'888', lower:'777', playerFavorite:'A', formPick:'888',
  winner:'777', bracketPick:'888'};
const form = {id:base.series, start:base.start, teamAId:'12', teamBId:'20', winner:'B', playerFavorite:'A',
  teamA:{five:{score:-0.1,mapIds:['10','11']}}, teamB:{five:{score:0.1,mapIds:['12']}}, fiveFavorite:'B'};

test('frozen form picks the identified team across side swaps and detects inconsistent snapshots', () => {
  const row = attachFive(base,form);
  assert.equal(row.fivePick,base.lower);
  assert.deepEqual(row.fiveMaps,{A:2,B:1});
  const swapped = attachFive({...base,localTeams:{A:'20',B:'12'},externalTeams:{A:'777',B:'888'},playerFavorite:'B'},
    {...form,teamAId:'20',teamBId:'12',winner:'A',playerFavorite:'B',
      teamA:form.teamB,teamB:form.teamA,fiveFavorite:'A'});
  assert.equal(swapped.fivePick,row.fivePick);
  for (const change of [{teamAId:'20'}, {start:'later'}, {fiveFavorite:'A'}, {winner:'A'},
    {teamB:{five:{score:0.1,mapIds:['12','12']}}}]) {
    assert.throws(() => attachFive(base,{...form,...change}));
  }
});

test('no maps, tied scores and neutral brackets stay distinct and out of the common denominator', () => {
  const correct = attachFive(base,form);
  const wrong = attachFive({...base,series:'2',winner:'888',bracketPick:null},{...form,id:'2',winner:'A'});
  const missing = attachFive({...base,series:'3'},{...form,id:'3',fiveFavorite:null,teamB:{five:{score:null,mapIds:[]}}});
  const tie = attachFive({...base,series:'4'},{...form,id:'4',fiveFavorite:'tie',teamB:{five:{score:-0.1,mapIds:['15']}}});
  const result = compare([correct,wrong,missing,tie]);
  assert.deepEqual(result.all.fivePick,{picks:2,correct:1,correctLower:1,wrongLower:1});
  assert.equal(result.all.formPick.picks,4);
  assert.equal(result.shared.n,1);
  assert.equal(result.shared.scores.fivePick.correct,1);
  assert.equal(result.shared.scores.bracketPick.correct,0);
  assert.deepEqual(result.missingFive,['3']);
  assert.deepEqual(result.tiedFive,['4']);
  assert.equal(compare([]).shared.n,0);
});
