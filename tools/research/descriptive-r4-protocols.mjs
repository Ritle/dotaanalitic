// Offline verification of the private, already captured projections. No providers or DB.
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {replaySharedPlayerMap} from '../../packages/ingestion/dist/index.js';
import {candidate,policy} from './descriptive-vps/feed.mjs';
import {checkedKeys} from './descriptive-r4-exclusion-preflight.mjs';
import {pinned,sha} from './research-inputs.mjs';

const registrationSha256='9a1a8755b41df717fa3230ae567acf2ed1961e022aa07c782c50c1dae5c55a89';
const catalogueSha256='d00912a45a6f98a23f3fc865fb8d4ba3622af7eea11a9f891425006702a95a39';
const auditSha256='63008ddfe05adc1a5d724e75673ff4d3f9c98f18bb5c0d76d1f2e09e4338c769';
const packetSha256='4880631cf02dcb173ff2e5ae48b814b3ee8c8097babb88afcd00a17ed8428ff8';
const evidence=(name,digest)=>pinned('docs/evidence/descriptive-r4-'+name+'-20261224.json',digest);

export function verifyMap(body,reference,accounts,catalogue,now) {
  const {id,league,series,series_type,start_time,radiant,dire}=reference;
  const record=JSON.parse(body);
  replaySharedPlayerMap(record,id);
  assert(Buffer.from(JSON.stringify(record)).equals(body),'noncanonical_projection');
  const artifact=sha(body),fetchedAt=record.fetchedAt;
  const result=candidate({id,fetchedAt,artifact},{sha256:artifact,body},catalogue,now);
  assert.equal(result.status,'valid','archive_rejected');
  const m=result.match;
  assert.deepEqual([m.leagueid,m.series_id,m.series_type,m.start_time,m.radiant_team_id,m.dire_team_id],
    [league,series,series_type,start_time,radiant,dire],'membership_changed');
  const actual=new Set(m.players.map(p=>p.account_id));
  assert(accounts.length && accounts.length===new Set(accounts).size &&
    accounts.every(a=>actual.has(a)),'account_link_mismatch');
  return {id,league,series,fetchedAt,artifact,accountLinks:accounts.length};
}

export function exactScope(ids,files) {
  assert.deepEqual([...files].sort(),ids.map(id=>id+'.json').sort(),'packet_scope_changed');
}

export function verifyPacket(maps) {
  assert.equal(sha(maps.map(m=>m.id+' '+m.artifact).join('\n')),packetSha256,'packet_changed');
}

export async function inspect(dir,auditFile,now=new Date().toISOString()) {
  const registration=await evidence('exclusion-registration',registrationSha256);
  const {inventory,inputs}=await evidence('exclusion-snapshot',registration.snapshotSha256);
  const review=await evidence('meetings',inputs.meetings);
  const history=await evidence('history',inputs.history);
  assert.deepEqual(checkedKeys({review,history}),inventory);
  const ids=inventory.mapIds,folder=join(dir,'r4-protocols-20261224');
  exactScope(ids,await readdir(folder));
  const membership=JSON.parse(await readFile(join(dir,history.membership.file)));
  assert.equal(sha(membership.body),history.membership.sha256);
  const refs=JSON.parse(membership.body).rows.filter(r=>ids.includes(r.id));
  assert.deepEqual(refs.map(r=>r.id).sort(),[...ids].sort());
  const audit=await pinned(auditFile,auditSha256);
  const catalogue=policy(JSON.parse(await readFile('tools/research/descriptive-vps/catalogue.json')));
  assert.equal(catalogue.sha256,catalogueSha256);
  const maps=[],linked=new Set();
  for(const id of ids) {
    const ref=refs.find(r=>r.id===id);
    assert(history.groups.some(g=>g.series===ref.series && g.league===ref.league && g.mapIds.includes(id)));
    const accounts=audit.players.filter(p=>p.selected.absentMapIds.includes(id)).map(p=>p.selected.account);
    accounts.forEach(account=>linked.add(account));
    const body=await readFile(join(folder,id+'.json'));
    const row=verifyMap(body,ref,accounts,catalogue,now);
    assert(Date.parse(row.fetchedAt)>Date.parse(registration.archive.exposureCheckedAt),'before_authorization');
    maps.push(row);
  }
  verifyPacket(maps);
  return {format:'descriptive-r4-protocols-v1',registrationSha256,snapshotSha256:registration.snapshotSha256,
    catalogueSha256,auditSha256,packetSha256,
    linkedAccounts:linked.size,accountLinks:maps.reduce((n,m)=>n+m.accountLinks,0),maps};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [dir,auditFile,mode]=process.argv.slice(2);
  assert(dir && auditFile && mode==='--verify');
  const receipt=JSON.parse(await readFile('docs/evidence/descriptive-r4-protocols-20261224.json'));
  const verified=await inspect(dir,auditFile);
  assert.deepEqual(verified,receipt);
  console.log(JSON.stringify({verified:verified.maps.length,packetSha256:verified.packetSha256}));
}
