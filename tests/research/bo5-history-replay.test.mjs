import assert from 'node:assert/strict';
import test from 'node:test';
import {overlapsByGroup,scopeGroups,terminalScore} from '../../tools/research/bo5-history-replay.mjs';

const first={series_type:1,radiant:'11',dire:'12',radiant_win:true,start_time:100,duration:20};
const second={...first,radiant:'12',dire:'11',radiant_win:false,start_time:135};
const third={...first,start_time:170};

test('checks terminal score with side swaps and refuses incomplete or contradictory series',()=>{
  assert.deepEqual(terminalScore([second,first]),{'11':2,'12':0});
  assert.equal(terminalScore([first]),null);
  assert.equal(terminalScore([first,second,third]),null);
  assert.equal(terminalScore([first,{...second,radiant:'13'}]),null);
  assert.equal(terminalScore([first,{...second,start_time:110}]),null);
  assert.deepEqual(terminalScore([first,{...second,radiant_win:true}].map(r=>({...r,series_type:3}))),{'11':1,'12':1});
});

test('preserves whole-group exclusions for a registered sibling or series',()=>{
  const shortfall={meetings:[{id:'99',groups:[
    {reasons:[],group:'7/10',membership:['101','102']},
    {reasons:[],group:'7/11',membership:['103','104']},
    {reasons:['UNVERIFIED_LINEUP'],group:'7/12',membership:['105']}
  ]}]};
  const baseline={excludedIds:['104'],excludedSeries:[]};
  const registry={inventory:{mapIds:['102'],openDotaSeriesIds:['11']}};
  const groups=scopeGroups(shortfall,baseline,registry);
  assert.deepEqual(groups.map(g=>[g.ids,g.reservedMembers,g.reservedSeriesId]),[
    [['101','102'],['102'],false],
    [['103','104'],['104'],true]
  ]);
});

test('rejects cross-group player overlap, but allows exact boundaries and separate players',()=>{
  const map=(id,start,end,player)=>({matchId:id,startedAtUs:start,completedAtUs:end,teamA:[{playerId:player}],teamB:[]});
  const past=map('1','110','140','9');
  const groups=[{series:'3',maps:[map('3','100','130','9')]},
    {series:'4',maps:[map('4','140','150','9')]},
    {series:'5',maps:[map('5','130','145','8')]},
    {series:'6',maps:[map('6','140','160','8')]}];
  assert.deepEqual([...overlapsByGroup(groups,[past])].sort(),['3','5','6']);
  assert.equal(overlapsByGroup([{series:'7',maps:[past]}],[past]).size,0);
});
