import assert from 'node:assert/strict';
import test from 'node:test';
import {compareFinal, summarize} from '../../tools/research/bo5-form-bracket-comparison.mjs';

const start = '2020-01-01T00:00:00.000Z';
const form = {id:'11', league:'9', start, teamAId:'70', teamBId:'80', winner:'B', playerFavorite:'B'};
const stage = {series:'11', stage:'main', start, edition:'fixture', byStage:0.6, upperWon:false};
const bracket = {series:'11', stage:'main', teamIdSource:'opendota', completedBeforeFinal:true,
  upper:'123', lower:'456', winner:'456'};
const map = {id:'17', startedAt:start, linkedProvider:'opendota', linkedProviderSeriesId:'11', externalLeague:'9',
  isPro:true, ingestState:'accepted', radiant:'80', dire:'70', externalRadiant:'456', externalDire:'123'};
const group = {providerSeriesId:'11', bestOf:5, maps:[map]};

test('first map maps both team namespaces regardless of Radiant, Dire or A/B order', () => {
  const row = compareFinal(form,stage,bracket,group);
  assert.deepEqual([row.formPick,row.bracketPick,row.winner], ['456','123','456']);
  const swapped = {...form,teamAId:'80',teamBId:'70',winner:'A',playerFavorite:'A'};
  assert.equal(compareFinal(swapped,stage,bracket,group).formPick, row.formPick);
  for (const invalid of [{...map,externalRadiant:'999'}, {...map,startedAt:'2020-02-01T00:00:00Z'},
    {...map,linkedProviderSeriesId:'2'}, {...map,isPro:false}]) {
    assert.throws(() => compareFinal(form,stage,bracket,{...group,maps:[invalid]}));
  }
  assert.throws(() => compareFinal({...form,winner:'A'},stage,bracket,group));
  assert.throws(() => compareFinal(form,stage,{...bracket,teamIdSource:'pandascore'},group));
});

test('neutral, unavailable and conflicting picks keep separate denominators', () => {
  const opposed = compareFinal(form,stage,bracket,group);
  const neutral = compareFinal(form,{...stage,byStage:0.5},bracket,group);
  const ties = ['tie',null].map(playerFavorite =>
    compareFinal({...form,playerFavorite},stage,bracket,group));
  const wrongLower = compareFinal({...form,winner:'A'},{...stage,upperWon:true},{...bracket,winner:'123'},group);
  const summary = summarize([opposed,neutral,...ties,wrongLower]);
  assert.deepEqual(summary.formLower,{picks:3,correct:2,wrong:1});
  assert.deepEqual(summary.neutralBracket,{n:1,form:{picks:1,correct:1}});
  assert.deepEqual(summary.disagree,{n:2,form:{picks:2,correct:1},bracket:{picks:2,correct:1}});
  assert.equal(summary.paired.n,2);
  assert.equal(summarize([]).form.picks,0);
});
