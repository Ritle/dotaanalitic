import assert from 'node:assert/strict';
import test from 'node:test';
import {alignForm} from '../../tools/research/bo5-four-final-form.mjs';
import {compare} from '../../tools/research/bo5-exact-five-bracket.mjs';

const target = {id:'81',start:'2020-01-01T03:00:00Z',teamAId:'900',teamBId:'800',teamAWon:true};
const bracket = {series:'81',upper:'800',lower:'900',winner:'900',teamIdSource:'opendota',completedBeforeFinal:true,stage:'main'};
const stage = {series:'81',stage:'main',edition:'fixture',start:target.start,upperWon:false,byStage:0.6};
const signals = {playerFavorite:'A',fiveFavorite:'B'};

test('newly recovered external team IDs survive side swaps and reject a mismatched winner or cutoff', () => {
  const result = alignForm(target,signals,bracket,stage);
  assert.deepEqual([result.formPick,result.fivePick,result.bracketPick],['900','800','800']);
  const reversed = alignForm({...target,teamAId:'800',teamBId:'900',teamAWon:false},
    {playerFavorite:'B',fiveFavorite:'A'},bracket,stage);
  assert.deepEqual([reversed.formPick,reversed.fivePick],[result.formPick,result.fivePick]);
  assert.throws(() => alignForm(target,signals,{...bracket,lower:'7'},stage));
  assert.throws(() => alignForm(target,signals,{...bracket,winner:'800'},stage));
  assert.throws(() => alignForm(target,signals,bracket,{...stage,start:'later'}));
});

test('ties and missing joint history remain visible outside the common denominator', () => {
  const missing = alignForm(target,{...signals,fiveFavorite:null},bracket,stage);
  const neutral = alignForm(target,signals,bracket,{...stage,byStage:0.5});
  const tied = alignForm(target,{...signals,fiveFavorite:'tie'},bracket,stage);
  assert.equal(neutral.bracketPick,null);
  assert.equal(missing.fivePick,null);
  assert.equal(tied.fivePick,null);
  assert.equal(compare([missing]).shared.n,0);
  assert.deepEqual(compare([missing]).missingFive,['81']);
  assert.deepEqual(compare([tied]).tiedFive,['81']);
});
