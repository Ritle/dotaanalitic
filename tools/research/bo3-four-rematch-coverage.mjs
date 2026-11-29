import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {priorRematches} from './bo3-rematch-coverage.mjs';
import {bandOf} from './bo3-rematch-strata.mjs';

const inputs={
  history:['.tools/s3-09-series-five-history.json','d303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f'],
  dreamLeague:['.tools/s309-development-r1.json','3f2e106de2798fa93bcbff47f6dca6597b4d9063f1c6d6cbdc9381b00aebe35c'],
  native:['.tools/bo5-path-sources.json','bc7b8e3b3b0f78514f96297b4190258eece00baa8a745b891bba80ed3e9445ac'],
  wallachiaEvaluation:['docs/evidence/s3-09-wallachia-development-evaluation.json','f969f078428020925abb6e11f28cdbff61085c448b92f7cff5cbc1a4d0550679']
};
const expected={'17765':28,'17891':36,'18058':39,'18358':38};
const excluded=new Set(Object.keys(expected));

export function coverageRow(target,history) {
  const {sides,difference,...base}=target;
  assert(sides.length===2 && sides.every(side=>side.length===5));
  const players=sides.flat();
  for (const field of ['accountId','playerId']) {
    assert(players.every(p=>typeof p[field]==='string' && /^[1-9]\d*$/.test(p[field])));
    assert.equal(new Set(players.map(p=>p[field])).size,10);
  }
  assert(Number.isFinite(difference));
  const keys=sides.map(side=>side.map(p=>p.accountId).sort().join('/'));
  const earlier=history.filter(s=>BigInt(s.end)<BigInt(base.cutoff));
  const eligible=earlier.filter(s=>!excluded.has(s.league) && s.id!==base.id && s.keys.every(Boolean));
  const prior=priorRematches({...base,keys},eligible);
  const p=eloLink(difference);
  return {...base,keys,probabilityA:p,band:bandOf(p),earlierArchiveSeries:earlier.length,
    eligibleHistorySeries:eligible.length,prior};
}

export function summarize(rows) {
  const bins=Object.fromEntries([50,60,70,80,90].map(b=>{
    const band=rows.filter(r=>r.band===b);
    const covered=band.filter(r=>r.prior.length).length;
    const noSource=band.filter(r=>r.eligibleHistorySeries===0).length;
    return [b,{covered,other:band.length-covered-noSource,noSource}];
  }));
  return {targets:rows.length,withEligibleSource:rows.filter(r=>r.eligibleHistorySeries>0).length,
    covered:rows.filter(r=>r.prior.length>0).length,commonBands:Object.values(bins).filter(b=>b.covered && b.other).length,bins};
}

export async function writeCoverage(wallachia,editions,out) {
  const [history,dl,native,reference]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  assert.deepEqual(editions,reference.editions,'archived Elo reproduction');
  const nodes=new Map(native.find(s=>s.leagueId==='17765').series.map(s=>[s.id,s]));
  const dream=dl.result.rows.filter(r=>r.bestOf===3 && r.status==='ready').map(r=>{
    const id=r.seriesKey.replace(/^opendota:/,''),node=nodes.get(id),t=r.input;
    assert(node?.bracket && node.maps[0]===t.firstMapId && t.firstMapId===r.result.scenario.targetMatchId);
    assert.deepEqual(node.maps.toSorted(),t.mapIds.toSorted());
    assert.equal(BigInt(node.start)*1000000n,BigInt(t.cutoffAtUs));
    assert.equal(r.result.scenario.cutoffAtUs,t.cutoffAtUs);
    for (const side of ['teamA','teamB']) {
      const ids=players=>players.map(p=>p.accountId+'/'+p.playerId).sort();
      assert.deepEqual(ids(t[side]),ids(r.result.scenario[side]));
    }
    return {id,league:'17765',firstMap:t.firstMapId,cutoff:t.cutoffAtUs,sides:[t.teamA,t.teamB],
      difference:r.result.features.eloDifference};
  });
  const rows=[...dream,...wallachia].map(t=>coverageRow(t,history.accepted));
  assert.equal(rows.length,141);
  assert.equal(new Set(rows.map(r=>r.id)).size,141);
  const byLeague=Object.fromEntries(Object.entries(expected).map(([id,n])=>{
    const group=rows.filter(r=>r.league===id);
    assert.equal(group.length,n);
    return [id,summarize(group)];
  }));
  const remaining=history.accepted.filter(s=>!excluded.has(s.league) && s.keys.every(Boolean));
  const firstAvailable=remaining.toSorted((a,b)=>Number(BigInt(a.end)-BigInt(b.end)))[0];
  const result={format:'bo3-four-rematch-coverage-v1',purpose:'development_only',deployable:false,
    registration:'7e7ef4d',availability:history.availability,inputs,wallachiaInventory:reference.inventory,
    excludedEditions:[...excluded],sourceSeries:history.accepted.length,earliestEligibleEnd:firstAvailable.end,
    byLeague,rows};
  const body=JSON.stringify(result,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(byLeague),firstAvailable.end);
}
