import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned, sha} from './bo3-premier-details.mjs';

const inventorySha = 'c36e516b7b8974b761139eadc181e242d5bb20c4e091e3003ea78f3670b5ad43';
const pairedSha = 'c5241e3102c5a012d8f95482513b72d3dba9d095402a9501d057865e427f3910';

function checkAccounts(accounts) {
  assert.equal(accounts.length,10);
  assert.equal(new Set(accounts).size,10);
  assert(accounts.every(id=>typeof id==='string' && /^[1-9]\d*$/.test(id) && BigInt(id)<4294967295n));
}

// Target slots 0..4 and 5..9 come from the two frozen BO3 lineups.
// Historical sides do not determine the target side of a player.
export function coveredPlayers(accounts, maps, cutoffAt, windowDays) {
  checkAccounts(accounts);
  const cutoff=Date.parse(cutoffAt)/1000;
  assert(Number.isSafeInteger(cutoff) && Number.isSafeInteger(windowDays) && windowDays>0);
  const oldest=cutoff-windowDays*86400;
  const participants=new Set();
  assert.equal(new Set(maps.map(m=>m.id)).size,maps.length);
  for (const m of maps) {
    checkAccounts(m.accounts);
    assert(Number.isSafeInteger(m.end) && m.end>=oldest && m.end<cutoff,'map outside history window');
    assert(m.accounts.some(id=>accounts.includes(id)),'unrelated historical map');
    for (const id of m.accounts) participants.add(id);
  }
  return {a:accounts.slice(0,5).filter(id=>participants.has(id)).length,
    b:accounts.slice(5).filter(id=>participants.has(id)).length};
}

export function chooseForecast(covered,base,full) {
  return covered.a>0 && covered.b>0 ? full : base;
}

export function compare(rows) {
  function score(key) {
    const {n,correct,ties,brier,logLoss}=forecastMetrics(rows.map(r=>({probability:r[key],teamAWon:r.teamAWon})));
    return {n,correct,ties,brier,logLoss};
  }
  const base=score('base'), bilateral=score('bilateral');
  return {base,full:score('full'),bilateral,
    deltaBrier:rows.length ? bilateral.brier-base.brier : null,
    deltaLogLoss:rows.length ? bilateral.logLoss-base.logLoss : null,
    changedFavourites:rows.filter(r=>Math.sign(r.base-0.5)!==Math.sign(r.bilateral-0.5)).length};
}

async function evaluate() {
  const [inventory,paired]=await Promise.all([
    pinned('docs/evidence/s3-09-bo3-fresh-history-inventory.json',inventorySha),
    pinned('docs/evidence/s3-09-bo3-fresh-paired-replay.json',pairedSha)
  ]);
  assert.equal(paired.inventorySha,inventorySha);
  assert.equal(inventory.windowDays,30);
  const maps=new Map(inventory.maps.map(m=>[m.id,m]));
  const lineups=new Map(inventory.rows.map(r=>[r.seriesId,r]));
  assert.equal(maps.size,inventory.maps.length);
  assert.equal(lineups.size,143);
  assert.equal(paired.rows.length,lineups.size);
  assert.equal(new Set(paired.rows.map(r=>r.seriesId)).size,lineups.size);
  const rows=paired.rows.map(r=>{
    const lineup=lineups.get(r.seriesId);
    assert.equal(lineup.edition,r.edition);
    assert.equal(lineup.cutoffAt,r.cutoffAt);
    assert.equal(lineup.timelyIds.length,0);
    // The paired replay contains only previously cleared and identity-verified additions.
    const additions=r.added.map(id=>{
      assert(lineup.additionalIds.includes(id) && maps.has(id),'unapproved history ID');
      return maps.get(id);
    });
    const covered=coveredPlayers(lineup.accounts,additions,r.cutoffAt,inventory.windowDays);
    const bilateral=chooseForecast(covered,r.before,r.after);
    return {edition:r.edition,seriesId:r.seriesId,cutoffAt:r.cutoffAt,covered,addedMaps:additions.length,
      base:r.before,full:r.after,bilateral,teamAWon:r.teamAWon};
  });
  const triggered=rows.filter(r=>r.covered.a>0 && r.covered.b>0);
  const none=rows.filter(r=>r.addedMaps===0).length;
  const overall=compare(rows);
  for (const [variant,parent] of [[overall.base,paired.pooled.before],[overall.full,paired.pooled.after]]) {
    for (const metric of Object.keys(variant)) assert.equal(variant[metric],parent[metric]);
  }
  assert.equal(triggered.length,12);
  return {format:'bo3-bilateral-history-v1',purpose:'conditional_development',independent:false,deployable:false,
    registration:'85122e6',inventorySha,pairedSha,coverage:{none,oneSide:rows.length-none-triggered.length,both:triggered.length},
    overall,triggered:compare(triggered),byEdition:Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.edition))
      .map(([edition,group])=>[edition,{overall:compare(group),triggered:compare(triggered.filter(r=>r.edition===edition))}])),rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected new output file path');
  const report=await evaluate();
  const bytes=JSON.stringify(report)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(bytes),coverage:report.coverage,overall:report.overall,triggered:report.triggered}));
}
