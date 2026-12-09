import assert from 'node:assert/strict';
import test from 'node:test';
import {groupedWindowReportFixture} from '../../tests/fixtures/bo3-window-report-synthetic.mjs';
import {evaluateSyntheticGroupedWindow} from './bo3-grouped-window-report.mjs';

const find=(r,id)=>r.rows.find(x=>x.slotId===id);
const approx=(a,b)=>assert(Math.abs(a-b)<1e-12,[a,b].join(' != '));

test('keeps the registered denominator and separate result and forecast counters',()=>{
  const r=evaluateSyntheticGroupedWindow(groupedWindowReportFixture());
  assert.equal(r.deployable,false);
  assert.equal(r.syntheticOnly,true);
  assert.deepEqual(r.outcomes,{played:5,technical_played:1,technical_unplayed:1,cancelled:1,other_format:1,
    unverified_played:0,pending:0});
  assert.equal(r.forecasts.no_attempt,4);
  assert.equal(r.forecasts.unavailable,1);
  assert.equal(r.forecasts.late,1);
  assert.equal(r.forecasts.timely,3);
  assert.deepEqual(r.coverage,{registered:9,knownPlayedBO3:6,playedDenominator:6,verifiedNontechnicalPlayedBO3:5,
    scored:2,shareOfPlayed:2/6,shareOfVerifiedNontechnicalPlayed:2/5});
  assert.equal(find(r,'9304').forecastStatus,'timely');
  assert.equal(find(r,'9304').metricStatus,'technical_result');
  assert.equal(find(r,'9305').forecastStatus,'no_attempt');
  assert.equal(find(r,'9305').metricStatus,'technical_result');
  assert.equal(find(r,'9303').metricStatus,'no_forecast');
  assert.equal(find(r,'9309').metricStatus,'unavailable_forecast');
  assert.equal(find(r,'9302').metricStatus,'late_forecast');
});

test('technical, missing and late records do not change Brier, log loss or calibration',()=>{
  const input=groupedWindowReportFixture();
  const first=evaluateSyntheticGroupedWindow(input);
  assert.equal(first.metrics.n,2);
  assert.equal(first.metrics.correct,2);
  approx(first.metrics.brier,0.065);
  approx(first.metrics.logLoss,-(Math.log(0.8)+Math.log1p(-0.3))/2);
  assert.equal(first.metrics.reliability.reduce((sum,bin)=>sum+bin.n,0),2);
  input.forecasts.find(x=>x.slotId==='9302').probability=0;
  input.forecasts.find(x=>x.slotId==='9304').probability=0;
  assert.deepEqual(evaluateSyntheticGroupedWindow(input).metrics,first.metrics);
});

test('one microsecond before actual start passes; at the earlier schedule or actual start is late',()=>{
  const input=groupedWindowReportFixture(), forecast=input.forecasts.find(x=>x.slotId==='9302');
  forecast.storedAt='2030-01-02T09:59:58.000009Z';
  assert.equal(evaluateSyntheticGroupedWindow(input).metrics.n,3);
  input.slots.find(x=>x.slotId==='9302').scheduledAt='2030-01-02T09:59:58.000009Z';
  assert.equal(find(evaluateSyntheticGroupedWindow(input),'9302').forecastStatus,'late');
  assert.equal(evaluateSyntheticGroupedWindow(input).metrics.n,2);
});

test('a missing or incomplete outcome-coverage list leaves the denominator unknown',()=>{
  const input=groupedWindowReportFixture();
  input.outcomes=input.outcomes.filter(r=>r.slotId!=='9303');
  const r=evaluateSyntheticGroupedWindow(input);
  assert.equal(r.coverage.registered,9);
  assert.equal(r.coverage.playedDenominator,null);
  assert.equal(r.coverage.shareOfPlayed,null);
  assert.equal(find(r,'9303').outcomeStatus,'pending');
  assert.equal(r.metrics.n,2);
  const sparse=groupedWindowReportFixture();
  sparse.inventoryComplete=false;
  assert.equal(evaluateSyntheticGroupedWindow(sparse).coverage.shareOfVerifiedNontechnicalPlayed,null);
});

test('unknown result proof or a different opening lineup is visible and cannot score',()=>{
  const input=groupedWindowReportFixture();
  input.outcomes.find(x=>x.slotId==='9301').status='unverified_played';
  input.forecasts.find(x=>x.slotId==='9307').openingMatches=false;
  const r=evaluateSyntheticGroupedWindow(input);
  assert.equal(find(r,'9301').metricStatus,'result_unverified');
  assert.equal(find(r,'9307').metricStatus,'opening_unverified_or_changed');
  assert.equal(r.metrics.n,0);
  assert.equal(r.metrics.brier,null);
  assert.equal(r.metrics.logLoss,null);
  assert.equal(r.coverage.knownPlayedBO3,6);
  assert.equal(r.coverage.shareOfVerifiedNontechnicalPlayed,null);
});

test('refuses real inputs, duplicate primaries and reuse of a canonical map',()=>{
  const input=groupedWindowReportFixture();
  assert.throws(()=>evaluateSyntheticGroupedWindow({...input,syntheticOnly:false}),/synthetic-only/);
  assert.throws(()=>evaluateSyntheticGroupedWindow({...input,forecasts:[...input.forecasts,input.forecasts[0]]}),/duplicate forecast/);
  input.outcomes.find(x=>x.slotId==='9302').mapIds[0]=input.outcomes[0].mapIds[0];
  assert.throws(()=>evaluateSyntheticGroupedWindow(input),/canonical map reused/);
});
