import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {prepareReleaseHistory,reviewedIdentityEvidence} from '../../packages/db/dist/index.js';
import {releaseHistorySource} from '../../packages/db/dist/v1-release-inventory.js';
import {prepareV1PerMapFeatureHistory} from '../../packages/db/dist/v1-features.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {numericReviews} from './bo5-finalist-accounts.mjs';
import {exclusion,reviewAdditionalHistory} from './dl30-round2-history-review.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';

const auditPin=['.tools/dl30-round2-input-audit-r2.json','934f17e507ca0bc1d3f5ee857b46729ac633f65bc89c78922a69153e1d8b1ec1'];
const localPin=['.tools/ken-birmingham-identity-audit-r1.json','0822331f23e5eb5c16c821682d08079e80450bc33d522805628651c9e707cf40'];
const nativePin=['.tools/dl30-round2-native-clocks-r1.json','f83ad761e3605465a9347405397b90dae0b69c6a0471d47cdb7012d19a0ffaa1'];
const valvePin=['.tools/ken-birmingham-valve-19090-r1.json','9d5db3c3b1d6a4d60112af791a9bb886055bc83821a1a5fad588486d9f64f860'];
const profilePin=['.tools/bo5-dl28q-accounts.gz','01d1894124a19757d45f68c8c06be20085b52b47f7c68acc0786c25f252efa1f'];
const draftPin=['docs/evidence/s3-04-conditional-protocol.json','7f88a919de2bbd2cf3e61b95476c0bb7c435dd4d8f191aff2365838c2ef9eeab'];
const account='353424606', ken='218367241', series='opendota:1055765', league='19090';
const ids=['8652508076','8652572868'];

const [output,...extra]=process.argv.slice(2);
assert(output && !extra.length,'expected a new report path');
const [audit,local,native,valve,draft,profileBytes]=await Promise.all([
  ...[auditPin,localPin,nativePin,valvePin,draftPin].map(pin=>pinned(...pin)),readFile(profilePin[0])
]);
assert.equal(sha(profileBytes),profilePin[1]);
const archive=JSON.parse(gunzipSync(profileBytes));
const target=native.rows.find(row=>row.meeting==='1847876');
assert.equal(target.state,'corroborated');
assert.equal(target.cutoff,local.cutoff);
assert.equal(local.account,account);
assert.deepEqual(local.maps,ids);
assert.equal(local.frozenIdentityRows,0);
assert.deepEqual(local.currentEvidence,[]);

const [inventory,exposed,reserved,bindings,oldTests,retest,localTests]=await Promise.all([
  audit.inputs.inventory,audit.inputs.exposed,audit.inputs.reserved,audit.inputs.bindings,
  audit.historyReview.sources.originalMapTest,audit.historyReview.sources.repeatMapTest,audit.historyReview.sources.localTests
].map(pin=>pinned(...pin)));
const guard={leagues:new Set(audit.historyReview.protectedLeagues),series:new Set(reserved.excludedSeries),ids:new Set(reserved.excludedIds)};
for(const row of [...oldTests.ledger,...retest.ledger]){
  guard.ids.add(row.matchId);
  guard.series.add(row.seriesKey);
}
for(const row of localTests.rows){
  guard.ids.add(row.mapId);
  if(row.seriesId) guard.series.add('opendota:'+row.seriesId);
}
assert.equal(exclusion({seriesKey:series},league,ids,guard),null);
assert.equal(String(valve.info.league_id),league);
const members=valve.series_infos.filter(r=>r.series_id===1055765);
assert.equal(members.length,1);
assert.deepEqual(members[0].match_ids.map(String).sort(),ids);
const exposure=exposed.audit.rows.find(r=>'opendota:'+r.providerSeriesId===series);
assert(exposure.previouslyExposed && exposure.independence==='exposed');
assert.deepEqual(exposure.mapIds.toSorted(),ids);
for(const id of ids){
  const row=draft.dispositions.find(r=>r.matchId===id);
  assert(row?.nominalWindow==='train' && row.partition===null);
}

const body=archive.sources.profiles[account];
const profileSources={...archive.sources,profiles:{[account]:body}};
const batch=numericReviews([account],profileSources).get(account);
assert(batch && archive.plans[account]?.reasons.length===0);
assert.equal(batch.accounts[0].accountId,account);
assert.equal(batch.source.fetchedAt,'2026-11-28T14:31:31.656Z');
assert(batch.reviewedAt<inventory.source.request.snapshotAt);
assert(!inventory.source.identities.some(r=>r.externalAccountId===account));
// Reserve an internal ID in this replay so the proof can be passed through
// the same numeric identity and feature checks as the frozen history.
const nextId=String(inventory.source.identities.reduce((max,r)=>BigInt(r.playerId)>max?BigInt(r.playerId):max,0n)+1n);
const proof=reviewedIdentityEvidence(batch,batch.accounts[0],nextId).claim;
const identity={...proof,observationId:'archived:'+account};
const raw=inventory.source.candidates.filter(m=>ids.includes(m.matchId));
assert.equal(raw.length,2);
for(const m of raw){
  const meta=inventory.metadata.find(r=>r.matchId===m.matchId);
  assert.equal(meta.leagueId,league);
  assert.deepEqual([meta.radiantProviderTeamId,meta.direProviderTeamId].sort(),
    [members[0].team_id_1,members[0].team_id_2].map(String).sort());
  assert(m.players.some(p=>p.sourceAccountId===ken) && m.players.some(p=>p.sourceAccountId===account));
}
const supplemental=prepareV1PerMapFeatureHistory({
  ...releaseHistorySource(inventory.source),candidates:raw,identities:[...inventory.source.identities,identity]
});
assert.deepEqual(supplemental.maps.map(m=>m.matchId).sort(),ids);
assert(supplemental.maps.every(m=>m.seriesKey===series));

const {history}=prepareReleaseHistory(inventory), allowed=new Map();
for(const r of exposed.audit.rows){
  const key='opendota:'+r.providerSeriesId;
  if(r.previouslyExposed && r.independence==='exposed' && !reserved.excludedSeries.includes(key) &&
    !r.mapIds.some(id=>reserved.excludedIds.includes(id))) for(const id of r.mapIds) allowed.set(id,key);
}
const baseMaps=history.maps.filter(m=>allowed.get(m.matchId)===m.seriesKey);
const existing=(await reviewAdditionalHistory({history,inventory,baseMaps,exposed,reserved})).maps;
assert.equal(existing.length,audit.historyMaps);
const meeting=audit.rows.find(r=>r.meeting===target.meeting);
const roster=meeting.first.bindings.map(id=>bindings.find(b=>b.id===id))
  .sort((a,b)=>a.teamId.length-b.teamId.length||a.teamId.localeCompare(b.teamId));
const [teamA,teamB]=roster.map(b=>b.players.map(({playerId,accountId})=>({playerId,accountId})));
const cutoff=String(evidenceMicros(target.cutoff));
const scenario={schemaVersion:1,cutoffAtUs:cutoff,targetMatchId:null,teamA,teamB,
  lineup:{basis:'expected',source:'expected_roster_catalogue_bindings',revision:meeting.first.bindings.join('/'),
    selectedAtUs:String(evidenceMicros(meeting.first.at))}};
const replay=(maps,identities)=>createV1FeatureBuilder({...history,maps,identities,snapshotAtUs:cutoff,
  sourceFingerprint:sha(JSON.stringify(maps.map(m=>m.matchId))) })(scenario);
const before=replay(existing,history.identities);
const after=replay([...existing,...supplemental.maps],[...history.identities,identity]);
const kenHistory=r=>[...r.teamA,...r.teamB].find(p=>p.accountId===ken).maps;
assert.equal(kenHistory(before),3);
assert.equal(kenHistory(after),5);
assert(ids.every(id=>after.history.usedMatchIds.includes(id)));
assert.equal(after.status,'ready',JSON.stringify(after.reasons));
const report={format:'ken-birmingham-history-replay-v1',purpose:'development_input_availability_only',
  meeting:target.meeting,cutoff:target.cutoff,account,series,league,mapIds:ids,
  archivedProfile:{url:batch.source.url,sha256:batch.source.payloadSha256,fetchedAt:batch.source.fetchedAt,
    reviewedAt:batch.reviewedAt,alias:batch.accounts[0].alias},
  inputArchives:{round2:auditPin,local:localPin,native:nativePin,valve:valvePin,profile:profilePin,draft:draftPin},
  unchangedOperationalSnapshot:{ken:kenHistory(before),playersMeetingMinimum:before.coverage.playersMeetingMinimum},
  withArchivedProof:{ken:kenHistory(after),playersMeetingMinimum:after.coverage.playersMeetingMinimum,minimum:after.coverage.minimumPlayerMaps},
  historicalForecastIssued:false};
const result=JSON.stringify(report,null,2)+'\n';
await writeFile(output,result,{flag:'wx'});
console.log(sha(result),JSON.stringify({before:report.unchangedOperationalSnapshot,after:report.withArchivedProof}));
