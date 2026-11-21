import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { seriesCandidateProbability } from '../../packages/prediction/dist/series/candidate.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { assess } from './wallachia-bo3-assessment.mjs';
import { orientations } from './bo3-queue-calibration.mjs';
import { verifiedWinner } from './bo3-queue-quality.mjs';
import { sha } from './bo3-gap-source.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';

const prefix='docs/evidence/s3-09-';
const inputHash='20c79873f59b0aeec67851b049d2c77aa8b8d1d0fa61c28e66ed32d80029941e';
const policyHash='2c3e6dbabac4301329c022af637050d3dff1ada81a662ce41dc4272d1a57edaa';
const terminalHashes={wallachia:'9e0d17af2517aa1f41199423cd78347172af77121fec0b8af672899f4c7d21de',
  'four-edition':'161a902439c91955e308b1f0bba7786935b2e4fd1158474023e5699513af8211'};

function snapshotTeams(inv) {
  const meta=new Map(inv.metadata.map(m=>[m.matchId,m])),directory=new Map();
  for(const m of inv.source.candidates) for(const side of ['radiant','dire']) {
    const provider=meta.get(m.matchId)[side+'ProviderTeamId'],local=m[side+'TeamId'];
    if(!provider || !local) continue;
    if(directory.has(provider)) assert.equal(directory.get(provider),local);
    directory.set(provider,local);
  }
  return directory;
}
export function canonicalRow(row,canonicalA,canonicalB) {
  assert(/^[1-9]\d*$/.test(canonicalA) && /^[1-9]\d*$/.test(canonicalB) && canonicalA!==canonicalB);
  assert.equal(row.after,eloLink(row.eloDifference));
  const swapped=BigInt(canonicalA)>BigInt(canonicalB);
  const eloDifference=swapped?-row.eloDifference:row.eloDifference;
  const map=eloLink(eloDifference),candidate=seriesCandidateProbability(map,3);
  assert(Math.abs(map-(swapped?1-row.after:row.after))<1e-12);
  assert.equal(Math.sign(map-0.5),Math.sign(candidate-0.5));
  return { seriesId:row.seriesId,edition:row.edition,cutoffAtUs:row.cutoffAtUs,
    teamAId:swapped?row.teamBId:row.teamAId,teamBId:swapped?row.teamAId:row.teamBId,
    canonicalA:swapped?canonicalB:canonicalA,canonicalB:swapped?canonicalA:canonicalB,swapped,
    teamAWon:swapped?!row.teamAWon:row.teamAWon,eloDifference,map,candidate,constant:0.5 };
}
async function build() {
  const source=await pinned(prefix+'bo3-freshness-quality.json',inputHash);
  const policy=await pinned('tools/research/series-validation-policy.json',policyHash);
  assert(source.developmentOnly && !source.activated && !source.prospective);
  const inv=await pinned(source.inventory.path,source.inventory.sha256);
  const directory=snapshotTeams(inv);
  const lookup=new Map(source.rows.map(r=>[r.seriesId,r]));
  assert.equal(lookup.size,source.evaluated);
  const rows=[],labels=[],editions=new Set(),allSeries=new Set();
  for(const [scope,hash] of Object.entries(terminalHashes)) {
    const terminal=await pinned(prefix+scope+'-bo3-terminal-assessment.json',hash);
    const reg=await pinned(prefix+scope+'-bo3-registration.json',terminal.registrationSha256);
    const results=new Map(terminal.labels.map(l=>[l.seriesId,l]));
    reg.window.editionIds.forEach(id=>editions.add(id));
    for(const r of reg.rows) {
      assert(!allSeries.has(r.seriesId));allSeries.add(r.seriesId);
      if(!lookup.has(r.seriesId)) continue;
      const old=lookup.get(r.seriesId),label=results.get(r.seriesId);
      assert(r.included);assert.equal(verifiedWinner(r,label),old.teamAWon);
      for(const k of ['edition','teamAId','teamBId']) assert.equal(r[k],old[k]);
      assert.equal(old.cutoffAtUs,r.scenario.cutoffAtUs);
      const archived=scope==='four-edition';
      const n=canonicalRow(old,archived?r.teamACanonicalId:directory.get(r.teamAId),archived?r.teamBCanonicalId:directory.get(r.teamBId));
      rows.push({...n,scope,featureSha256:old.afterFeatureSha256});
      labels.push({...label,teamAWon:n.teamAWon});
    }
  }
  assert.equal(allSeries.size,source.denominator);assert.equal(rows.length,lookup.size);
  const assessment=assess({denominator:allSeries.size,assessment:{rules:policy.evaluation},window:{editionIds:[...editions].sort()},
    rows:rows.map(r=>({...r,included:true,cutoffAt:new Date(Number(BigInt(r.cutoffAtUs)/1000n)).toISOString()}))},labels);
  for(const k of ['brier','logLoss','correct','ties']) assert(Math.abs(assessment.map[k]-source.registeredOrder.after[k])<1e-12);
  const favorite=Object.fromEntries(['map','candidate','constant'].map(k=>[k,orientations(rows,k).favorite]));
  return {format:'bo3-freshness-series-transform-v1',developmentOnly:true,independent:false,activated:false,inputHash,policyHash,
    terminalHashes,codeSha256:sha(await readFile(new URL(import.meta.url))),inventory:source.inventory,
    rule:'lower numeric canonical team ID within each meeting',canonicalSources:{wallachia:'unified history snapshot',
      'four-edition':'frozen registration directory'},denominator:allSeries.size,evaluated:rows.length,
    bootstrap:policy.evaluation.bootstrap,assessment,favorite,rows};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode=process.argv[2];assert(['build','verify'].includes(mode));
  const r=await build(),bytes=JSON.stringify(r,null,2)+'\n',output=prefix+'bo3-freshness-series-transform.json';
  if(mode==='build') await saveOnce(output,bytes);else assert.equal(await readFile(output,'utf8'),bytes);
  console.log(mode,r.evaluated,r.assessment.checks,r.assessment.upper95,sha(bytes));
}
