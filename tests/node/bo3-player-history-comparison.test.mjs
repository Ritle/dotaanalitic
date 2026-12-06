import assert from 'node:assert/strict';
import test from 'node:test';
import {historyGuard, pairedSummary, verdict} from '../../tools/research/bo3-player-history-comparison.mjs';
import {replayRolling} from '../../tools/research/bo3-rolling-core.mjs';

test('protection follows a sibling across inventories and fails closed on unknown membership', () => {
  const inventory = (id, leagueId, alias) => ({
    source:{candidates:[{matchId:id, seriesId:'local'}], aliases:alias ? [{provider:'opendota', seriesId:'local', providerSeriesId:'7'}] : []},
    metadata:[{matchId:id, leagueId}]
  });
  const guard = historyGuard([inventory('10','9',false), inventory('10',null,true), inventory('11','8',true)],
    new Set(), new Set(), new Set(['9']));
  assert.equal(guard({matchId:'11',seriesKey:'opendota:7'}), 'protected_series');
  assert.equal(guard({matchId:'10',seriesKey:'opendota:7'}), 'protected_edition');
  assert.equal(guard({matchId:'11',seriesKey:'opendota:8'}), 'unverified_membership');
  assert.equal(guard({matchId:'12',seriesKey:'opendota:7'}), 'unverified_membership');
  const maps = [inventory('10','9',true), inventory('11','8',true)];
  assert.equal(historyGuard(maps, new Set(['10']), new Set(), new Set())({matchId:'11',seriesKey:'opendota:7'}), 'protected_series');
  assert.equal(historyGuard(maps, new Set(), new Set(), new Set())({matchId:'11',seriesKey:'opendota:7'}), null);
});

test('the frozen state keeps individual counts even when a score is unavailable', () => {
  const lineup = n => Array.from({length:5}, (_, i) => ({accountId:String(n+i), playerId:String(200+n+i)}));
  const teamA=lineup(10), teamB=lineup(20);
  const target={teamA,teamB,cutoffAtUs:'20',seriesKey:'opendota:2',mapIds:['21']};
  const map={teamA,teamB,matchId:'11',seriesKey:'opendota:1',startedAtUs:'1',completedAtUs:'10',isPro:true,teamAWon:true};
  let observed;
  const result=replayRolling([map],[],target,[],'per_map',undefined,undefined,(a,b)=>{observed=[...a,...b];});
  assert.equal(result.difference,null);
  assert(observed.every(p=>p.completedMaps===1));
  assert.equal(observed[0].rating,1516);
  assert.equal(observed[5].rating,1484);
  assert.throws(()=>replayRolling([{...map,completedAtUs:'20'}],[],target),/availability/);
});

test('paired metrics retain the denominator, side A orientation and empty reliability bins', () => {
  const rows=[
    {seriesId:'1',direct:0.5,candidate:0.6,teamAWon:true},
    {seriesId:'2',direct:0.2,candidate:0.1,teamAWon:false},
    {seriesId:'3',direct:null,candidate:null,teamAWon:null}
  ];
  const result=pairedSummary(rows);
  assert.equal(result.played,3);
  assert.equal(result.paired,2);
  assert.equal(result.changedFavourite,1);
  assert.equal(result.baseline.ties,1);
  assert.equal(result.candidate.correct,2);
  assert.equal(result.candidate.reliability[3].observedWinRate,1);
  assert.equal(result.candidate.reliability[4].meanProbability,null);
  assert(result.bothImproved);
  assert.throws(()=>pairedSummary([...rows,rows[0]]));
  assert.throws(()=>pairedSummary([{...rows[2],direct:0.3}]),/asymmetric/);
  assert.equal(pairedSummary([]).bothImproved,false);
});

test('full paired coverage and strict improvement on every edition are required', () => {
  const editions={'19696':{paired:73,bothImproved:true},'19785':{paired:14,bothImproved:true},'19719':{paired:56,bothImproved:true}};
  assert.equal(verdict(editions),'passed_development_only');
  assert.equal(verdict({...editions,'19719':{paired:56,bothImproved:false}}),'failed_development_rule');
  assert.equal(verdict({...editions,'19719':{paired:55,bothImproved:true}}),'insufficient_coverage');
  assert.throws(()=>verdict({}));
});
