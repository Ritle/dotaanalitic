import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {compareStrata} from './bo3-rematch-strata.mjs';
import {sensitivity} from './bo3-pair-sensitivity.mjs';

const inputs={
  targets:['.tools/s309-bo3-four-edition-rematch-r1.json','5eee3d95be4d5a2f2ed4b7c8a689326396fb66941152374a59e9ab94ba3b1361'],
  early:['.tools/s309-bo3-early-pair-history-r1.json','57b338f3c56c28bf34a0c85f0725348e9cfc7fc82bac063d993c603b9ff741c3'],
  pilot:['.tools/s309-bo3-explorer-brackets-r1.json','3f5ae8c2121b37c033a9b7ae27036607bca142ee2b3d459598365310046de3f7'],
  queue:['.tools/s309-bo3-verify-rematch-queue-r1.json','36bcc125184643d64e21cf24b319bd2aafeee66ce590ac6926b00c9ce0b11ae6']
};

function index(rows) {
  const byId=new Map(rows.map(row=>[row.id,row]));
  assert.equal(byId.size,rows.length,'duplicate series ID');
  return byId;
}

export function joinComparison(targets,replayed,scores,bindings) {
  const byId=index(targets), scenarios=index(replayed), outcomes=index(scores);
  for (const lookup of [scenarios,outcomes]) assert.deepEqual(new Set(lookup.keys()),new Set(byId.keys()));
  const excluded=new Set(targets.map(row=>row.league));
  const prior=new Map();
  for (const b of bindings) {
    const target=byId.get(b.target);
    assert(target && target.cutoff===b.cutoff && BigInt(b.end)<BigInt(target.cutoff),'history cutoff');
    assert(!excluded.has(b.league) && b.series!==b.target && [1,3,5].includes(b.bestOf));
    const historyId=b.league+'/'+b.series;
    if (!prior.has(b.target)) prior.set(b.target,new Set());
    prior.get(b.target).add(historyId);
  }
  return targets.map(t=>{
    const scenario=scenarios.get(t.id), score=outcomes.get(t.id);
    assert.equal(score.edition,t.league);
    assert.equal(scenario.league,t.league);
    assert.equal(scenario.cutoff,t.cutoff);
    assert.equal(scenario.firstMap,t.firstMap);
    assert.deepEqual(scenario.sides.map(side=>side.map(p=>p.accountId).sort().join('/')),t.keys);
    assert.equal(score.difference,scenario.difference);
    assert.equal(eloLink(score.difference),t.probabilityA);
    assert.equal(typeof score.teamAWon,'boolean');
    return {id:t.id,league:t.league,cutoff:t.cutoff,keys:t.keys,control:t.probabilityA,
      winner:score.teamAWon?'A':'B',prior:[...(prior.get(t.id)??[])].sort()};
  });
}

export async function writeComparison(scenarios,scores,dreamLeagueArtifact,out) {
  const [targets,early,pilot,queue]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  assert.deepEqual([dreamLeagueArtifact.path,dreamLeagueArtifact.sha256],targets.inputs.dreamLeague);
  const bindings=early.rows.map(({target,series})=>({target:target.id,cutoff:target.cutoff,
    series:series.id,league:series.league,end:series.end,bestOf:series.bestOf}));
  bindings.push(...pilot.rows.filter(r=>r.countsInHistory),
    ...queue.rows.filter(r=>r.status==='confirmed' && r.countsInHistory));
  const rows=joinComparison(targets.rows,scenarios,scores,bindings);
  assert.equal(rows.length,141);
  assert.equal(rows.filter(r=>r.prior.length).length,38);
  assert.equal(new Set(rows.flatMap(r=>r.prior)).size,43);
  const strata=compareStrata(rows);
  const pairs=sensitivity(rows);
  const report={format:'bo3-four-rematch-comparison-v1',purpose:'development_only',independent:false,
    deployable:false,registration:'cebfc60',availability:targets.availability,inputs,dreamLeagueArtifact,
    wallachiaOutcomes:['docs/evidence/s3-09-wallachia-development-outcomes.json',
      '28f36bf43c39451382b08aef7f6e21b8b473b8a5c2fceb11bddecb56eec1b6a5'],
    weight:'covered_count_in_common_cell',rows,strata,pairs};
  const body=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify({raw:strata.raw,standardized:strata.standardized,byLeague:strata.byLeague,
    pairWeighted:pairs.full,omissions:pairs.omitted.length}));
}
