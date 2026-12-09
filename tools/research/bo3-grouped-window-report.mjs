import assert from 'node:assert/strict';
import {writeFile,readFile} from 'node:fs/promises';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {groupedWindowReportFixture} from '../../tests/fixtures/bo3-window-report-synthetic.mjs';
import {id,sha} from './exposure-ledger-core.mjs';

const resultStates=['played','technical_played','technical_unplayed','cancelled','other_format','unverified_played','pending'];
const forecastStates=['no_attempt','unavailable','timely','late','timing_unverified'];
const playedBO3=new Set(['played','technical_played','unverified_played']);
const technical=new Set(['technical_played','technical_unplayed']);
const least=(a,b)=>a<b?a:b;
const counters=states=>Object.fromEntries(states.map(name=>[name,0]));

function utcMicros(value){
  const parts=typeof value==='string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{3}|\d{6}))?Z$/.exec(value);
  assert(parts,'invalid UTC evidence clock');
  const second=Date.parse(parts[1]+'Z');
  assert(Number.isFinite(second)&&new Date(second).toISOString()===parts[1]+'.000Z','invalid UTC evidence clock');
  return BigInt(second)*1000n+BigInt((parts[2]??'').padEnd(6,'0'));
}

function indexed(rows,members,label){
  assert(Array.isArray(rows),'expected '+label+' rows');
  const bySlot=new Map();
  for(const row of rows){
    const slot=id(row.slotId);
    assert(!bySlot.has(slot),'duplicate '+label);
    if(members) assert(members.has(slot),'outside registered slots: '+label);
    bySlot.set(slot,row);
  }
  return bySlot;
}

function timing(forecast,result,registeredAt,originalStart){
  if(!forecast)return 'no_attempt';
  if(forecast.state==='unavailable'){
    assert(typeof forecast.reason==='string'&&forecast.reason.length>0,'missing unavailable reason');
    assert(forecast.probability===undefined||forecast.probability===null,'unavailable forecast has probability');
    return 'unavailable';
  }
  assert.equal(forecast.state,'issued','invalid forecast state');
  assert(Number.isFinite(forecast.probability)&&forecast.probability>=0&&forecast.probability<=1,'invalid forecast probability');
  const stored=utcMicros(forecast.storedAt);
  assert(stored>=registeredAt,'forecast precedes synthetic registration');
  const deadline=least(originalStart,utcMicros(forecast.scheduledAt));
  if(stored>=deadline)return 'late';
  if(!playedBO3.has(result.status)||result.firstMapAt==null)return 'timing_unverified';
  return stored<utcMicros(result.firstMapAt)?'timely':'late';
}

function exclusion(outcome,forecastState,forecast){
  if(technical.has(outcome))return 'technical_result';
  if(outcome==='cancelled')return 'cancelled';
  if(outcome==='other_format')return 'other_format';
  if(outcome==='pending')return 'pending_result';
  if(outcome==='unverified_played')return 'result_unverified';
  if(forecastState==='no_attempt')return 'no_forecast';
  if(forecastState==='unavailable')return 'unavailable_forecast';
  if(forecastState==='late')return 'late_forecast';
  if(forecastState!=='timely')return 'time_unverified';
  if(forecast.openingMatches!==true)return 'opening_unverified_or_changed';
  return 'eligible';
}

// Rehearsal only. Its inputs describe already reconciled results and immutable primary forecasts.
// It does not derive evidence from a provider, manage a registration, or evaluate deployment gates.
export function evaluateSyntheticGroupedWindow(input){
  assert(input?.format==='synthetic-grouped-bo3-report-input-v1'&&input.syntheticOnly===true,'synthetic-only report');
  assert.equal(typeof input.inventoryComplete,'boolean','inventory completeness required');
  const registeredAt=utcMicros(input.registeredAt);
  const slots=indexed(input.slots,null,'slot');
  assert(slots.size>0,'empty registered slot list');
  const outcomesBySlot=indexed(input.outcomes,slots,'outcome'),forecastsBySlot=indexed(input.forecasts,slots,'forecast');
  const outcomes=counters(resultStates),forecasts=counters(forecastStates);
  const rows=[],eligible=[],seriesIds=new Set(),mapIds=new Set();
  for(const [slotId,slot] of slots){
    const originalStart=utcMicros(slot.scheduledAt);
    assert(originalStart>registeredAt,'slot does not follow synthetic registration');
    const result=outcomesBySlot.get(slotId)??{status:'pending'};
    assert(Object.hasOwn(outcomes,result.status),'invalid result status');
    if(result.firstMapAt!=null)utcMicros(result.firstMapAt);
    if(result.status==='played'){
      const seriesId=id(result.seriesId);
      assert(!seriesIds.has(seriesId),'canonical series reused');
      seriesIds.add(seriesId);
      assert(Array.isArray(result.mapIds)&&[2,3].includes(result.mapIds.length),'verified BO3 requires two or three maps');
      for(const actual of result.mapIds){
        const mapId=id(actual);
        assert(!mapIds.has(mapId),'canonical map reused');
        mapIds.add(mapId);
      }
      assert.equal(typeof result.teamAWon,'boolean','verified series winner required');
      utcMicros(result.firstMapAt);
    }
    const forecast=forecastsBySlot.get(slotId);
    const forecastStatus=timing(forecast,result,registeredAt,originalStart);
    const metricStatus=exclusion(result.status,forecastStatus,forecast);
    outcomes[result.status]++;
    forecasts[forecastStatus]++;
    rows.push({slotId,outcomeStatus:result.status,forecastStatus,metricStatus});
    if(metricStatus==='eligible')eligible.push({probability:forecast.probability,teamAWon:result.teamAWon});
  }
  const metrics=forecastMetrics(eligible);
  const knownPlayedBO3=outcomes.played+outcomes.technical_played+outcomes.unverified_played;
  const denominatorComplete=input.inventoryComplete&&outcomes.pending===0;
  // Technical series with actual play stay in the all-played denominator. Missing scoreable
  // evidence never silently upgrades completeness or turns a miss into a wrong prediction.
  const playedDenominator=denominatorComplete?knownPlayedBO3:null;
  const ratio=n=>n===null||n===0?null:metrics.n/n;
  return {format:'synthetic-grouped-bo3-window-report-v1',syntheticOnly:true,deployable:false,
    independentEvaluation:false,denominatorComplete,rows,outcomes,forecasts,
    coverage:{registered:slots.size,knownPlayedBO3,playedDenominator,verifiedNontechnicalPlayedBO3:outcomes.played,
      scored:metrics.n,shareOfPlayed:ratio(playedDenominator),
      shareOfVerifiedNontechnicalPlayed:ratio(denominatorComplete&&outcomes.unverified_played===0?outcomes.played:null)},
    metrics};
}

async function cli(){
  assert.equal(process.argv.length,2,'this report uses the bundled synthetic fixture only');
  const report=evaluateSyntheticGroupedWindow(groupedWindowReportFixture());
  const bytes=JSON.stringify(report,null,2)+'\n';
  const digest=sha(bytes);
  const file=new URL('../../.tools/epl-monitor-preparation/bo3-grouped-window-report-synthetic-'+digest+'.json',import.meta.url);
  try{await writeFile(file,bytes,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}
  assert.equal(await readFile(file,'utf8'),bytes);
  console.log(JSON.stringify({path:fileURLToPath(file),sha256:digest,outcomes:report.outcomes,forecasts:report.forecasts,
    coverage:report.coverage,n:report.metrics.n,brier:report.metrics.brier,logLoss:report.metrics.logLoss}));
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await cli();
