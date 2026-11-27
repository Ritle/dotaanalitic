import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {archive,featureSnapshotReader} from './bo3-development-recency.mjs';
import {openingScenario} from './bo3-five-replay.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

export const baselineSha='eb9f52bd0c5c5b1567d81fa6c4ec4b9554c40681ebb885ad9ea521ed9016d374';
const root='docs/evidence/s3-09-bo3-';
export const windowSeconds=30*86400;
export async function loadTargets() {
  const five=await pinned(root+'five-replay.json',baselineSha);
  const premier=await pinned(root+'premier-replay.json',five.baselineSha256);
  const rolling=await pinned(root+'rolling-development.json',premier.baselineSha256);
  const [raw,original,reference,audit]=await Promise.all([
    pinned(...rolling.inputs.expanded),pinned(...rolling.inputs.original),pinned(...rolling.inputs.reference),
    pinned(root+'six-source-audit.json',five.auditSha256)
  ]);
  const extra=await readFile(root+'premier-inventory.json.gz');
  assert.equal(sha(extra),premier.additionalInventorySha256);
  const april=prepareReleaseHistory(JSON.parse(gunzipSync(extra))).history.maps;
  const editions=new Set(Object.keys(five.editions));
  const excluded=new Set([...raw.metadata,...original.metadata].filter(m=>editions.has(m.leagueId)).map(m=>m.matchId));
  for(const r of reference.series) for(const id of r.mapIds) excluded.add(id);
  for(const r of audit.rows) for(const m of r.uncounted) excluded.add(m.mapId);
  const history=archive(raw);
  const baselineMaps=new Map([...history.byId,...april.map(m=>[m.matchId,m])]);
  const readBase=featureSnapshotReader(history,excluded);
  const byId=new Map(raw.source.candidates.map(m=>[m.matchId,m]));
  const ready=five.rows.filter(r=>r.after!==null).sort((a,b)=>Number(a.cutoffAtUs)-Number(b.cutoffAtUs));
  const targets=[];
  for(const row of ready) {
    const {scenario}=openingScenario(byId.get(row.openingMapId),raw.source.identities);
    assert.equal(scenario.cutoffAtUs,row.cutoffAtUs);
    const ids=[...readBase(scenario).history.usedMatchIds,...april.map(m=>m.matchId)];
    ids.sort((a,b)=>Number(BigInt(a)-BigInt(b)));
    assert.equal(sha(JSON.stringify(ids)),row.historySha256,row.seriesId);
    const cutoff=Number(BigInt(row.cutoffAtUs)/1000000n);
    assert.equal(BigInt(cutoff)*1000000n,BigInt(row.cutoffAtUs));
    const accounts=[...scenario.teamA,...scenario.teamB].map(p=>p.accountId);
    const latest=new Map(accounts.map(id=>[id,0]));
    for(const id of ids) {
      const map=baselineMaps.get(id),end=Number(BigInt(map.completedAtUs))/1e6;
      for(const member of [...map.teamA,...map.teamB]) if(latest.has(member.accountId))
        latest.set(member.accountId,Math.max(end,latest.get(member.accountId)));
    }
    const lastBaselineEnd=accounts.map(id=>latest.get(id));
    assert(lastBaselineEnd.every(end=>end>0 && end<cutoff));
    targets.push({seriesId:row.seriesId,edition:row.edition,cutoff,historySha256:row.historySha256,
      accounts,lastBaselineEnd,baseline:new Set(ids),excludedMapIds:excluded});
  }
  assert.equal(targets.length,143);
  assert.equal(new Set(targets.map(t=>t.seriesId)).size,143);
  return targets;
}
export function captureWindows(targets) {
  return Object.entries(Object.groupBy(targets,t=>t.edition)).map(([edition,rows])=>({
    edition,from:Math.min(...rows.map(r=>r.cutoff))-windowSeconds,until:Math.max(...rows.map(r=>r.cutoff)),
    accounts:[...new Set(rows.flatMap(t=>t.accounts))].sort()
  }));
}
