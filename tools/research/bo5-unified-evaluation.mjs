import assert from 'node:assert/strict';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {compare} from './bo5-expanded-history.mjs';

// Edition-level categories in the pinned archive. A main event may have any tier.
const qualifiers = new Set(['19089','19245','19246','19247','19248','19699']);
const mainEvents = new Set(['17765','18324','18941','19099','19269','19435','19422','19543',
  '19696','19101','19785','19719','20279']);

function category(league) {
  if (qualifiers.has(league)) return 'qualifiers';
  assert(mainEvents.has(league),'unclassified edition: '+league);
  return 'mainEvents';
}

function metrics(rows,neutral=false) {
  const {n,accuracyN,correct,ties,accuracy,brier,logLoss} = forecastMetrics(rows.map(row=>({
    probability:neutral?0.5:row.seriesProbability,teamAWon:row.teamAWon
  })));
  return {n,accuracyN,correct,ties,accuracy,brier,logLoss};
}

export function unifiedReport(previous,finals) {
  const current = finals.map(row=>({...row,seriesProbability:row.researchSeriesProbability}));
  const comparison = compare(previous,current);
  const groups = {};
  for (const name of ['all','qualifiers','mainEvents']) {
    const selected = current.filter(row=>name==='all'||category(row.league)===name);
    const ready = selected.filter(row=>row.seriesProbability!==null);
    groups[name] = {series:selected.length,editions:[...new Set(selected.map(row=>row.league))].sort(),
      evaluated:metrics(ready),neutral:metrics(ready,true)};
  }
  return {comparison,groups};
}
