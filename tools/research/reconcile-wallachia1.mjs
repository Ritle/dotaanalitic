import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {pinned, sha} from './research-inputs.mjs';
import {reconcileEdition} from './reconcile-elite24.mjs';

const inputs = {
  'yr24-seven-input.json':'9cd4104d7ba2bf8e237484e4d946619fbaf8ac5d9323c790974ea11137a153ad',
  's3-09-pc2-2024-calendar-r1.json':'529b3adca2ba03db417e05303761ac364c43f4b7a510d8f424b25f25d12af6fa',
  'pc2-panel-503-ledger-r1.json':'7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d'
};
const pins = {pairs:'6692bd0e24fd50104b9d70aea1a644998e316fc00cada5dcc044694f7c605b89',
  valve:'97cd18ba3b33c195f6290dd8304e1d0eef21aaf07807d5ffb81a792f5265342d'};
const [output,archive,...rest]=process.argv.slice(2);
assert(output && !rest.length);
const [history,calendar,ledger]=await Promise.all(Object.entries(inputs).map(([file,digest])=>pinned('.tools/'+file,digest)));
const evidence=archive?JSON.parse(await readFile(archive)).evidence:{};
for (const [key,digest] of Object.entries(pins)) {
  if (!archive) evidence[key]=await pinned('.tools/s3-09-pc2-wall1-'+key+'-r1.json',digest);
  assert.equal(sha(JSON.stringify(evidence[key])+'\n'),digest);
}
const edition='7491',leagueId='16669';
const original=history.editions.find(e=>e.edition===edition && e.leagueId===leagueId);
const old=calendar.editions.find(e=>e.edition===edition && e.leagueId===leagueId);
assert.deepEqual(evidence.valve.nodes,original.valve.grid.nodes.filter(n=>n.type===2),'Archived bracket has changed');
const maps=history.openDota.rows.filter(r=>String(r.leagueid)===leagueId && r.series_type===1);
const review=reconcileEdition({old,maps,schedule:original.meetings,stages:original.catalogue.stages,
  inventory:ledger.inventory,...evidence});
assert.equal(review.summary.exposedMaps,review.summary.uniqueMaps,'Review any previously unseen maps');
const result={format:'bo3-wallachia1-reconciliation-v1',edition,leagueId,inputs,pins,evidence,...review,
  registryVerifiedAt:'2026-12-07T22:41:44.557Z',registryRevisionCount:ledger.revisions.length,
  independentlyAdmitted:0,registrationPerformed:false};
await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log(review.summary);
