// Offline comparison only. No protocol files, database connection or registry writer.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {id,sha} from '../exposure-ledger-core.mjs';
import {pinned} from '../research-inputs.mjs';
import {fromKeys} from '../shared-exposure.mjs';

const gap = [
  '8774590801','8774642514','8775919432','8776058767','8777556612','8777647377','8777713189',
  '8783774718','8783830999','8786692968','8786812458','8786888121',
  '8793464883','8793585529','8794511950','8794593044','8794844055','8794924854','8796227220','8796321705'
];
const unique = values => [...new Set(values.map(id))].sort();
const key = (provider,value) => JSON.stringify([provider,id(value)]);

export function aclScope(proof) {
  assert.equal(proof.leagueId,'19575');
  const groups = proof.groups.map(g=>({
    keys:[key('opendota',g.providerSeriesId)],members:g.valveMatchIds.map(id)
  }));
  // The PC1 binding is for the meeting. Only the first map has a native series ID.
  groups.push({keys:[key('pandascore','1467989'),key('opendota','1093258')],
    members:['8794511950','8794593044']});
  assert.equal(groups.length,26);
  const all = groups.flatMap(g=>g.members);
  assert.equal(all.length,46);
  assert.equal(unique(all).length,46,'duplicate ACL map');
  assert.equal(new Set(groups.flatMap(g=>g.keys)).size,27,'invalid series grouping');
  const selected = groups.filter(g=>g.members.some(m=>gap.includes(m)));
  assert.equal(selected.length,14);
  const members = unique(selected.flatMap(g=>g.members));
  assert.equal(members.length,24);
  assert(gap.every(m=>members.includes(m)),'incomplete ACL scope');
  return {proposed:fromKeys(gap,selected.flatMap(g=>g.keys)),siblings:members.filter(m=>!gap.includes(m))};
}

export function compare({proposed,siblings},maps,keys) {
  const inventory = fromKeys(maps,keys);
  return {
    mapsChecked:inventory.mapIds.length,
    openDotaChecked:inventory.openDotaSeriesIds.length,
    pandaScoreChecked:inventory.pandaScoreMeetingIds.length,
    direct:inventory.mapIds.filter(m=>proposed.mapIds.includes(m)),
    sibling:inventory.mapIds.filter(m=>siblings.includes(m)),
    openDota:inventory.openDotaSeriesIds.filter(s=>proposed.openDotaSeriesIds.includes(s)),
    pandaScore:inventory.pandaScoreMeetingIds.filter(s=>proposed.pandaScoreMeetingIds.includes(s))
  };
}

export async function preview(privateDir) {
  const name = 'acl-r5-pc1-package/reviewed-series';
  const digest = '352f7c871279fc9642eb2d650e94996e41db06cfb6ef4c0a353dce141224516e';
  const proof = await pinned(join(privateDir,name+'.json'),digest);
  const scope = aclScope(proof);
  const listSha256 = sha(scope.proposed.mapIds.join('\n'));
  assert.equal(listSha256,'e0872c2336e830763bd7a278c0fe0ef3596ee312bd446cfaaf182ca4fe8dde1b');
  const {editions,sources,...result} = await compareFrozen(privateDir,scope);
  return {
    format:'acl-exclusion-preview-v1',leagueId:proof.leagueId,listSha256,...scope,...result,
    editionMatches:editions.filter(id=>id===proof.leagueId).length,
    sources:{[name]:digest,...sources},registrationAllowed:false,publicationAllowed:false
  };
}

// Compare another metadata inventory against exactly the same pinned partitions.
export async function compareFrozen(privateDir,scope) {
  const sources = {};
  async function load(name,digest,root='docs/evidence') {
    const data = await pinned(join(root,name+'.json'),digest);
    sources[name]=digest;
    return data;
  }
  const check = (maps,keys)=>compare(scope,maps,keys);
  const od = s=>key('opendota',s);
  const ps = s=>key('pandascore',s);
  const registration = await load('s3-09-bo3-v2-registration','212cb38ad0daa4b09534c07de90855e8888f4ccf6dc45c0ba4e8b30aad707e27',privateDir);
  const v2 = await load('s3-09-bo3-v2-inventory',registration.inventorySha256,privateDir);
  const early = await load('s3-09-bo3-2024-screen','76dcd42fff716ddc0ea5a42bda7904dda3901615275f1f76349d392cc5131703');
  const recent = await load('s3-09-bo3-2026-candidates','c3ac114260db137598e7af0578acec97080dc5c55961dcf7db4264de7d483904');
  const candidates = recent.editions.flatMap(e=>e.candidates);
  const screen = await load('s3-09-bo3-fresh-paired-gate','46063ad8b8d2571c73ce224192dfc00ba640c630e98a4ff543577d0eaaab3404',privateDir);
  const fresh = await load('s3-09-bo3-fresh-history-inventory',screen.inventorySha);
  const held = screen.held.map(r=>r.id);
  assert.deepEqual([...held,...screen.allowed].sort(),unique(fresh.maps.map(m=>m.id)));
  const r2 = await load('s3-04-r2-protocol','b0a7b34dd5d4caf88217e8d5a14310328f8368b52b94cd01727691ab50625efe');
  const r1 = await load('s3-04-conditional-protocol',r2.inputs.protocol.sha256);
  const metadata = await load('s304-r2-metadata-r1',r2.inputs.metadata.sha256,privateDir);
  assert.deepEqual(r1.dispositions.map(d=>d.matchId).sort(),unique(r2.targetLedger.mapIds));
  assert.deepEqual(metadata.map(r=>r.matchId).sort(),[...r2.targetLedger.mapIds,...r2.targetLedger.newHistoryIds].sort());
  const h3 = await load('s3-04-h3-bracket-request-plan','36a082c5d45504ffbe1f372410f81c226ef8e43b62cfc0eb8bd49260b16f6cda');
  const batches = h3.events.flatMap(e=>e.batches.flatMap(b=>b.batch));
  const profile = await load('s3-04-h3-profile-comparison-plan','dba52bc4f361ea33e024972020d9e5f029bb0ecbc2c3db29a0690eeece775513');
  const expansion = await load('s3-04-h3-expansion','0f1d407b6f0806e8713ece0490829e6fda76fcca1455b33629173b0204899451');
  // Count a shared map once even when several experiments reuse the same split.
  const split = expansion.maps.map(m=>[m.id,m.series,m.window]).sort();
  for (const [name,digest] of Object.entries({
    'kill-rate':'282048c0e80d473b9ec62564a9cd2be0f4aadb3a231c04b64c1e60471635af3b',
    'role-practice':'fbc1899ce930abf5a7f063d9ff6d60e527b24ffb3e476a44e1e48fd9d9cb837d',
    'core-economy':'417ff234a321217087e87ac00b58125321f9fb7df6a33ee04838e7d057c58178',
    'mid-economy':'b287e5380fca46c6fba3468e3ccad4d98b62c84c5948f94db7623467f7a68eba',
    'first-tower':'31af55eb7aaa3c9a8e7af0980ed9f8b86bb408ecbc61b9254d8e8ac68ab48fbe'
  })) {
    const plan = await load('s3-04-h3-'+name+'-plan',digest);
    assert.deepEqual(plan.maps.map(m=>[m.matchId,m.seriesKey,m.window]).sort(),split);
  }
  const checks = {
    bo3V2:check(v2.rows.flatMap(r=>r.mapIds??[]),v2.rows.flatMap(r=>
      r.seriesId==null?[ps(r.meetingId)]:[ps(r.meetingId),od(r.seriesId)])),
    bo3V2History:check(v2.historyMaps.map(m=>m.id),v2.historyMaps.map(m=>od(m.series))),
    bo3Screen2024:check([],early.editions.flatMap(e=>e.rows.flatMap(r=>[ps(r.meetingId),...r.candidates.map(od)]))),
    bo3Candidates2026:check(candidates.flatMap(r=>r.mapIds).concat(recent.pandaAliases.map(a=>a.openDotaFirstMapId)),
      candidates.map(r=>od(r.seriesId))
      .concat(recent.pandaAliases.flatMap(a=>[ps(a.pandaScoreMatchId),od(a.openDotaSeriesId)]))),
    bo3FreshSeries:check([],fresh.rows.map(r=>od(r.seriesId))),
    bo3FreshAllowed:check(screen.allowed,[]),
    draftR1:check(r1.dispositions.map(d=>d.matchId),r1.dispositions.flatMap(d=>d.seriesKey?[d.seriesKey]:[])),
    draftR2:check(metadata.map(m=>m.matchId),metadata.flatMap(m=>
      m.sourceSeriesId==null?[]:[key(m.seriesProvider,m.sourceSeriesId)])),
    h3BracketBatches:check(batches.flatMap(b=>b.targets),batches.map(b=>b.series)),
    h3Profile:check(profile.maps.map(m=>m.matchId),profile.maps.map(m=>m.seriesKey)),
    h3Expansion:check(expansion.maps.map(m=>m.id),expansion.maps.map(m=>m.series))
  };
  const overlaps = Object.entries(checks).filter(([,c])=>
    c.direct.length || c.sibling.length || c.openDota.length || c.pandaScore.length).map(([name])=>name);
  return {
    checks,overlaps,
    draftOriginalPartitions:r1.dispositions.filter(d=>scope.siblings.includes(d.matchId))
      .map(({matchId,seriesKey,partition})=>({matchId,seriesKey,partition})),
    bo3Held:screen.held.filter(r=>scope.proposed.mapIds.includes(r.id)||scope.siblings.includes(r.id)),
    editions:[...early.editions,...recent.editions,...h3.events].map(e=>e.providerLeagueId??e.leagueId),
    sources
  };
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [dir,mode,...extra] = process.argv.slice(2);
  assert(dir && (!mode || mode==='--verify') && !extra.length,'expected private metadata directory [--verify]');
  const report = await preview(dir);
  if (mode==='--verify') {
    const expected = JSON.parse(await readFile('docs/evidence/acl-exclusion-preview.json','utf8'));
    assert.deepEqual(report,expected,'ACL preview changed');
    console.log(JSON.stringify({verified:true,listSha256:report.listSha256,sources:Object.keys(report.sources).length}));
  } else console.log(JSON.stringify(report,null,2));
}
