import assert from 'node:assert/strict';
import test from 'node:test';
import {matchResult} from '../../tools/research/historical-bo3-background-results.mjs';
import {completionIssue, frame} from '../../tools/research/historical-bo3-elo-frames.mjs';

const slots = [0,1,2,3,4,128,129,130,131,132];
const players = slots.map((slot,i) => ({slot,account:String(i+11),player:String(i+1)}));
const owners = new Map(players.map(p => [p.account,p.player]));
const meeting = {meetingId:'1000',edition:'fixture',seriesId:'9',cutoff:1000,openingMap:'999',
  players,historyQualified:true};
const ids = ['1','2','3','4','5'];
const maps = Object.fromEntries(ids.map((id,i) => [id,{seriesId:'8',start:100+i*10,end:105+i*10,
  seriesEnd:200,radiant:'10',dire:'11',leagueId:'7',accounts:players.map(p => p.account)}]));
const results = Object.fromEntries(ids.map(id => [id,{radiantWon:true,observedAt:new Date(1000000).toISOString()}]));

test('series completion follows team IDs across side swaps and rejects an undecided or overplayed series', () => {
  const switched = {...maps,2:{...maps['2'],radiant:'11',dire:'10'}};
  const context = {winsRequired:2,mapIds:['1','2']};
  assert.equal(completionIssue('8',context,switched,results),'no_clinch');
  assert.equal(completionIssue('8',{...context,mapIds:['1','2','3']},switched,results),null);
  assert.equal(completionIssue('8',{...context,mapIds:['1','2','3']},maps,results),'played_after_clinch');
  assert.equal(completionIssue('8',context,maps,{}),'missing_sibling_evidence');
});

test('winner evidence requires matching teams, series, map times and an actual outcome', () => {
  const row = {series:'8',league:'7',radiant:'10',dire:'11',start_time:100,duration:5,radiant_win:false};
  const observed = results['1'].observedAt;
  assert.equal(matchResult(row,maps['1'],observed).radiantWon,false);
  assert.equal(matchResult({...row,radiant_win:null},maps['1'],observed),null);
  for (const mismatch of [{radiant:'11',dire:'10'},{series:'99'},{duration:6}])
    assert.throws(() => matchResult({...row,...mismatch},maps['1'],observed));
});

test('late evidence supports only the retrospective frame; cutoff equality and target history are rejected', () => {
  const f = frame(meeting,ids,maps,results,owners);
  assert.equal(f.status,'retrospective_ready');
  assert.equal(f.minimumTimelyMaps,0);
  assert(f.players.radiant.every(p => p.rating>1500 && p.completedMaps===5));
  assert(f.players.dire.every(p => p.rating<1500 && p.completedMaps===5));
  const timely = Object.fromEntries(ids.map(id => [id,{...results[id],observedAt:new Date(999000).toISOString()}]));
  assert.equal(frame(meeting,ids,maps,timely,owners).minimumTimelyMaps,5);
  for (const override of [{seriesEnd:1000},{seriesId:'9'}])
    assert.throws(() => frame(meeting,ids,{...maps,1:{...maps['1'],...override}},results,owners));
  assert.equal(frame(meeting,ids,maps,{},owners).status,'background_results_incomplete');
  assert.equal(frame({...meeting,historyQualified:false},[],{}, {},owners).players,null);
});
