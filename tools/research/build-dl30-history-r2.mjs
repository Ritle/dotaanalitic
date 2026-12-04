import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {createDatabase,OutcomeVerifier,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {buildV1Features} from '../../packages/prediction/dist/v1-features.js';
import {decodeHistory,historyRevision,loadSharedHistory} from './dl30-shared-history.mjs';
import {exclusion} from './dl30-round2-history-review.mjs';
import {readDl30Revisions} from './read-dl30-journal.mjs';
import {pinned,sha} from './research-inputs.mjs';

const [output,...extra]=process.argv.slice(2);
assert(output && !extra.length,'Expected a new output directory');
const dbUrl=new URL(process.env.DATABASE_URL);
assert(['localhost','127.0.0.1'].includes(dbUrl.hostname) && dbUrl.pathname==='/dota_analytics');
const registryUrl=process.env.RESEARCH_DATABASE_URL;
const ken='218367241';
const us=at=>String(BigInt(Date.parse(at))*1000n);
const [base,audit,qualifier,birmingham,applied,{records}]=await Promise.all([
  loadSharedHistory({url:registryUrl}),
  pinned('.tools/dl30-round2-input-audit-r2.json',historyRevision.originAuditSha256),
  pinned('.tools/ken-qualifier-import-r1.json','0099538c8d3aae9b8a87495da210a9623d114bcef38eebb8ade3ab40e4c458cb'),
  pinned('.tools/ken-birmingham-history-replay-r1.json','1e4f2ac1393062ec5df4be32aa060d1e669d73f3df6954539e32fcf61e5c6c57'),
  pinned('.tools/karma-profile-import-r1/maps-applied.json','5ec9fe345108c7aaae4495808c82b0f15b006139de22210e547f61ff735875a6'),
  readDl30Revisions(registryUrl)
]);
assert.deepEqual(applied.maps.map(m=>m.mapId),birmingham.mapIds);
const groups=[
  {series:'opendota:'+qualifier.series,league:qualifier.league,ids:qualifier.ids},
  {series:birmingham.series,league:birmingham.league,ids:birmingham.mapIds}
];
const [reserved,original,repeat,local]=await Promise.all([
  audit.inputs.reserved,audit.historyReview.sources.originalMapTest,
  audit.historyReview.sources.repeatMapTest,audit.historyReview.sources.localTests
].map(pin=>pinned(...pin)));
const guard={leagues:new Set(audit.historyReview.protectedLeagues),series:new Set(reserved.excludedSeries),
  ids:new Set(reserved.excludedIds)};
for(const row of [...original.ledger,...repeat.ledger]){
  guard.ids.add(row.matchId);
  guard.series.add(row.seriesKey);
}
for(const row of local.rows){
  guard.ids.add(row.mapId);
  if(row.seriesId)guard.series.add('opendota:'+row.seriesId);
}
for(const {series,league,ids} of groups){
  assert.equal(exclusion({seriesKey:series},league,ids,guard),null);
  assert(!base.history.maps.some(m=>m.seriesKey===series || ids.includes(m.matchId)));
}

const db=createDatabase(dbUrl.href);
let snapshot;
try{
  // The verifier takes a shared row lock while checking the saved receipt.
  snapshot=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    const {rows:[clock]}=await sql`SELECT transaction_timestamp() AS at`.execute(tx);
    const at=clock.at.toISOString();
    const maps=[];
    for(const {series,ids} of groups){
      const {rows:members}=await sql`SELECT m.id::text FROM matches m JOIN series s ON s.id=m.series_id
        WHERE s.provider='opendota' AND s.provider_series_id=${series.split(':')[1]} ORDER BY m.id`.execute(tx);
      assert.deepEqual(members.map(m=>m.id),ids);
      for(const id of ids){
        const {rows:protectedMaps}=await sql`SELECT 1 FROM training_dataset_maps
          WHERE match_id=${id} AND split='test'`.execute(tx);
        assert.equal(protectedMaps.length,0);
        const result=await new OutcomeVerifier(tx).verifyProMap({matchId:id,snapshotAt:at,teamASide:'radiant'});
        assert.equal(result.status,'verified',JSON.stringify({id,reasons:result.reasons}));
        const {rows:slots}=await sql`SELECT player_id::text,source_account_id::text,player_slot FROM match_players
          WHERE match_id=${id} ORDER BY player_slot`.execute(tx);
        assert.deepEqual(slots.map(p=>p.player_slot),[0,1,2,3,4,128,129,130,131,132]);
        const members=slots.map(p=>({playerId:p.player_id,accountId:p.source_account_id}));
        assert.equal(new Set(members.map(p=>p.accountId)).size,10);
        assert(members.some(p=>p.accountId===ken));
        maps.push({matchId:id,seriesKey:series,startedAtUs:us(result.startedAt),completedAtUs:us(result.completedAt),
          isPro:true,teamA:members.slice(0,5),teamB:members.slice(5),teamAWon:result.teamAWon,
          outcomeReceiptId:result.outcomeReceiptId,payloadSha256:result.sourceEvidence.payloadSha256,
          fetchedAtUs:us(result.sourceEvidence.receiptFetchedAt),labelVerifiedAtUs:us(result.labelVerifiedAt),factClocks:[]});
      }
    }
    const accounts=[...new Set(maps.flatMap(m=>[...m.teamA,...m.teamB].map(p=>p.accountId)))];
    const proof=await readAccountEvidence(tx,accounts);
    for(const member of maps.flatMap(m=>[...m.teamA,...m.teamB])){
      const identity=resolveIdentity(proof,member.accountId,null);
      assert.equal(identity.status,'verified',member.accountId);
      assert.equal(identity.playerId,member.playerId);
    }
    return {at,maps,proof};
  });
}finally{await db.destroy();}

const identities=new Map(base.history.identities.map(row=>[row.observationId,row]));
for(const row of snapshot.proof){
  const prior=identities.get(row.observationId);
  if(prior)assert.deepEqual(row,prior);
  else identities.set(row.observationId,row);
}
const maps=[...base.history.maps,...snapshot.maps];
const history={...base.history,maps,identities:[...identities.values()],snapshotAtUs:us(snapshot.at),
  sourceFingerprint:sha(JSON.stringify([base.history.sourceFingerprint,snapshot.maps,snapshot.proof]))};
const kenMaps=feature=>[...feature.teamA,...feature.teamB].find(p=>p.accountId===ken).maps;
const baseline={...base.history,snapshotAtUs:history.snapshotAtUs};
const coverage=records.filter(r=>r.entry.meetingId>='1847888' && r.entry.meetingId<='1847899').map(record=>{
  assert.equal(sha(record.inputBody),record.score.inputSha256);
  const frozen=JSON.parse(record.inputBody);
  assert.equal(frozen.historyArtifactSha256,historyRevision.artifactSha256);
  const scenario={...frozen.feature.scenario,cutoffAtUs:history.snapshotAtUs};
  const before=buildV1Features(baseline,scenario);
  const after=buildV1Features(history,scenario);
  assert.equal(after.status,'ready',JSON.stringify({meeting:record.entry.meetingId,reasons:after.reasons}));
  const row={meetingId:record.entry.meetingId,before:before.status,after:after.status};
  if(row.meetingId!=='1847895')return row;
  assert.equal(kenMaps(before),3);
  assert.equal(kenMaps(after),3+snapshot.maps.length);
  assert(snapshot.maps.every(m=>after.history.usedMatchIds.includes(m.matchId)));
  return {...row,kenBefore:kenMaps(before),kenAfter:kenMaps(after)};
});
assert.equal(new Set(coverage.map(r=>r.meetingId)).size,12);
const raw=Buffer.from(JSON.stringify({...base,history,frozenAt:snapshot.at}));
const compressed=gzipSync(raw);
const manifest={...historyRevision,artifactSha256:sha(compressed),jsonSha256:sha(raw),bytes:raw.length,
  compressedBytes:compressed.length,maps:maps.length,identityEvidence:identities.size};
decodeHistory(compressed,manifest);
await mkdir(output);
await writeFile(join(output,'history.json.gz'),compressed,{flag:'wx'});
await writeFile(join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
const checks={parentSha256:historyRevision.artifactSha256,checkedAt:snapshot.at,mapIds:snapshot.maps.map(m=>m.matchId),
  coverage,forecastIssued:false};
await writeFile(join(output,'coverage.json'),JSON.stringify(checks,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({manifest,checks}));
