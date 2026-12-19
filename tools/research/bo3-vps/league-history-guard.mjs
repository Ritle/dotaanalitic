import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../../packages/db/dist/index.js';
import {ProviderIdSchema} from '../../../packages/ingestion/dist/index.js';
import {pinned,readSnapshot,sha} from '../research-inputs.mjs';
import {decodeHistory,feedHistoryRevision} from '../dl30-shared-history.mjs';
import {readR4,h2R4Sha256} from '../h2-screen-sources.mjs';
import {readSharedH2Reservation} from '../dl30-h2-shared-membership.mjs';
import {reviewedBindings,dl30Reservation} from '../dl30-playoff-exposure.mjs';
import {loadInventory,inventorySha} from '../bo3-fresh-paired-source.mjs';
import {archiveMaps} from './accounts.mjs';
import {readIndexSnapshot} from './history-coverage.mjs';
import {inspectLeague} from './league-coverage.mjs';

const parentSha='b3b52cf506222575b9b0365e8130492e2f9c980eb03475b4b1e2a5feb0678552';
const witnessSha='d2db4b9bf157f571df990d5d64196ef15dea78580e84d6ee514e3bd1f81b71a7';
const packetSha='44b9ef4e0dd73a70f9550c5599f0c6c6dab72e0ae0e9b0ecd05a80254b3695f9';
const reportSha='2be7127eee348dfa80501774bcb90a867292b51c4e3a1a85f2c42bc573eeaa1f';
const id=x=>typeof x==='string' && ProviderIdSchema.safeParse(x).success;

// No league, time or format filter here. Any unexpected sibling invalidates the plan.
export function queryFor(groups) {
  const keys=Object.keys(groups).sort();
  assert(keys.length && keys.length<=100 && keys.every(id));
  return `SELECT count(*)::int AS n,json_agg(json_build_array(match_id::text,leagueid::text,series_id::text,start_time,series_type,radiant_team_id::text,dire_team_id::text,lobby_type) ORDER BY match_id) AS games
FROM matches WHERE series_id IN (${keys.join(',')})`;
}

export function membership(receipt,groups,league) {
  assert.equal(receipt.query,queryFor(groups));
  assert.equal(sha(receipt.body),receipt.sha256);
  const {rows,rowCount,err}=JSON.parse(receipt.body);
  assert(rowCount===1 && rows.length===1 && err===null);
  const [{n,games}]=rows;
  assert(Array.isArray(games) && n===games.length && n===Object.values(groups).flat().length);
  const seen=new Set(),pairs=new Map();
  for(const row of games) {
    assert(Array.isArray(row) && row.length===8);
    const [map,edition,series,start,format,a,b,lobby]=row;
    assert(id(map) && !seen.has(map) && id(series) && groups[series]?.includes(map));
    assert(edition===league && lobby===1 && Number.isSafeInteger(start) && start>0 &&
      start*1000<Date.parse(receipt.fetchedAt) && id(a) && id(b) && a!==b && [0,1,2].includes(format));
    seen.add(map);
    const pair=[format,...[a,b].sort()];
    if(pairs.has(series))assert.deepEqual(pairs.get(series),pair);
    pairs.set(series,pair);
  }
  return games;
}

// A match in a disclosure list is not permission to load results or train.
// Only a previously checked complete archive can be proposed for offline review.
export function reviewSeries(rows,state) {
  const [, ,series,,format]=rows[0],maps=rows.map(r=>r[0]).sort();
  const reasons=[];
  const hits=ids=>maps.some(m=>ids.includes(m));
  if(!maps.every(m=>state.listedMaps.includes(m)))reasons.push('MAP_EXPOSURE_UNCONFIRMED');
  if(!state.listedSeries.includes(series))reasons.push('SERIES_EXPOSURE_UNCONFIRMED');
  if(hits(state.reservedMaps) || state.reservedSeries.includes(series))reasons.push('RESERVED_SCOPE');
  if(state.claims?.some(c=>c.namespace==='map'?maps.includes(c.id):
    c.namespace==='opendota_series' && c.id===series))reasons.push('REGISTERED_COHORT');
  const bestOf=[1,3,5][format];
  if(!bestOf || maps.length<Math.ceil(bestOf/2) || maps.length>bestOf)reasons.push('FORMAT_COUNT_MISMATCH');
  if(!maps.every(m=>state.archive.includes(m)))reasons.push('NO_COMPLETE_ARCHIVE');
  return {series,maps,bestOf,claimsChecked:state.claims!==null,reasons,
    action:reasons.length?'hold':'review_archive'};
}

export function checkProjection(receipt,row) {
  const {projection:p,source}=receipt;
  assert.equal(sha(JSON.stringify(p)),receipt.projectionSha256);
  assert.deepEqual(receipt.sourceIssues,[]);
  assert(source.provider==='opendota' && source.endpoint==='/matches/'+row[0] && source.knownAt===null &&
    /^[a-f0-9]{64}$/.test(source.payloadSha256) && Date.parse(source.fetchedAt)>row[3]*1000);
  assert.deepEqual([String(p.match_id),String(p.leagueid),String(p.series_id),p.start_time,
    p.series_type,String(p.radiant_team_id),String(p.dire_team_id)],row.slice(0,7));
  const players=p.players.toSorted((a,b)=>a.player_slot-b.player_slot);
  assert.deepEqual(players.map(p=>p.player_slot),[0,1,2,3,4,128,129,130,131,132]);
  const accounts=players.map(p=>String(p.account_id));
  assert(accounts.every(x=>id(x) && BigInt(x)<=4294967295n) && new Set(accounts).size===10);
  return accounts;
}

async function artifact(client,digest) {
  const {rows:[file]}=await client.query('SELECT body FROM public.research_artifacts WHERE sha256=$1',[digest]);
  assert(file && sha(file.body)===digest,'missing or changed shared artifact');
  return file.body;
}

async function claims(client) {
  const {rows:[tables]}=await client.query(`SELECT to_regclass('public.research_cohort_claims') AS claims,
    to_regclass('public.research_cohort_receipts') AS receipts`);
  if(!tables.claims && !tables.receipts)return null;
  assert(tables.claims && tables.receipts,'partial registration schema');
  const {rows}=await client.query(`SELECT r.cohort_key,c.namespace,c.external_id::text AS id
    FROM public.research_cohort_receipts r LEFT JOIN public.research_cohort_claims c
      ON c.cohort_key=r.cohort_key AND c.namespace IN ('map','opendota_series')`);
  assert(rows.every(c=>id(c.id)),'unresolved registered cohort');
  return rows;
}

async function auditShared(client,rows) {
  const index=await readIndexSnapshot(client),r4=await readR4(client);
  assert(r4 && sha(r4)===h2R4Sha256);
  const baseline=JSON.parse(r4);
  const reservation=await readSharedH2Reservation(client);
  assert(reservation?.sha256===dl30Reservation && reservation.data.baselineSha256===h2R4Sha256);
  assert(reservation.data.registryRevisions.every(r=>index.revisions.includes(r)));
  const bindings=reviewedBindings().filter(b=>reservation.data.slots.includes(b.slot));
  assert.equal(bindings.length,reservation.data.slots.length);
  const registered=await claims(client);
  const {history}=decodeHistory(await artifact(client,feedHistoryRevision.artifactSha256),feedHistoryRevision);
  const premier=await archiveMaps(),fresh=await loadInventory();
  const maps=rows.map(r=>r[0]),series=[...new Set(rows.map(r=>r[2]))];
  const matches=ids=>maps.filter(m=>ids.includes(m));
  const sources={
    pointers:matches(index.ids),
    r2:matches(history.maps.map(m=>m.matchId)),
    premier:matches(premier.maps.map(m=>m.matchId)),
    paired:matches(fresh.maps.map(m=>m.id)),
    r4Maps:matches(baseline.mapIds),
    r4Series:series.filter(s=>baseline.openDotaSeriesIds.includes(s)),
    listedMaps:matches(index.inventory.mapIds),
    listedSeries:series.filter(s=>index.inventory.openDotaSeriesIds.includes(s))
  };
  const state={...sources,claims:registered,archive:[],reservedMaps:bindings.flatMap(b=>b.mapIds),
    reservedSeries:bindings.map(b=>b.seriesId)};
  const groups=[...Map.groupBy(rows,r=>r[2]).values()];
  // The November projection and its report are immutable shared artifacts.
  // Never open a new detail packet just because a map appeared in a list.
  const row=rows.find(r=>r[0]==='9036440165');
  assert(row && sources.r4Maps.includes(row[0]) && sources.r4Series.includes(row[2]));
  const candidate=groups.find(g=>g[0][2]===row[2]);
  assert.deepEqual(reviewSeries(candidate,state).reasons,['NO_COMPLETE_ARCHIVE']);
  const packet=JSON.parse(await artifact(client,packetSha));
  const report=JSON.parse(await artifact(client,reportSha));
  const reviewed=report.rows.filter(x=>x.matchId===row[0]);
  assert.equal(reviewed.length,1);
  assert(packet.matchId===row[0] && packet.status==='observed' && reviewed[0].assessment.sourceConsistent);
  assert(sha(JSON.stringify(packet.receipt))===sha(JSON.stringify(reviewed[0].receipt)),'archive mismatch');
  const accounts=checkProjection(packet.receipt,row);
  state.archive.push(row[0]);
  const decisions=groups.map(g=>reviewSeries(g,state)).sort((a,b)=>a.series.localeCompare(b.series));
  const registry={observedAt:index.checkedAt,revisions:index.revisions.length,
    revisionsSha:sha(index.revisions.join('')),pointerCount:index.ids.length,pointerSha:index.sha256,
    claimsInstalled:registered!==null,reservationSha:reservation.sha256,r4Sha:h2R4Sha256,
    r2Sha:feedHistoryRevision.artifactSha256,pairedSha:inventorySha};
  const archive={map:row[0],packetSha,reportSha,projectionSha:packet.receipt.projectionSha256,
    fetchedAt:packet.receipt.source.fetchedAt,priorIssues:reviewed[0].assessment.coverageReasons};
  return {accounts,registry,sources,archive,decisions};
}

async function currentIdentities(url,accounts) {
  const db=createDatabase(url);
  try {
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const facts=await readAccountEvidence(tx,accounts);
      const owners=accounts.map(account=>resolveIdentity(facts,account,null));
      const known=owners.filter(o=>o.status==='verified' && o.playerId).map(o=>o.playerId);
      assert.equal(known.length,new Set(known).size,'duplicate player');
      return {known:known.length,unresolved:accounts.flatMap((account,i)=>
        owners[i].status==='verified' && owners[i].playerId?[]:[{account,status:owners[i].status,slot:i<5?i:128+i-5}])};
    });
  } finally {await db.destroy();}
}

async function run(localPath,receipt,destination) {
  const url=new URL(process.env.DATABASE_URL);
  assert(url.hostname==='127.0.0.1' && url.port==='55440' && !url.search);
  const parent=await pinned('docs/evidence/s3-09-league-20359.json',parentSha);
  const local=await pinned(localPath,parent.localReportSha);
  assert.equal(receipt.sha256,witnessSha);
  const rows=membership(receipt,parent.absentWithSeries,parent.league);
  const current=await inspectLeague(url.href,parent.league,local.maps);
  for(const [map,,series,start,,radiant,dire] of rows) {
    for(const list of [local.maps,current.maps]) {
      const match=list.find(m=>m.map===map);
      assert(match && match.status==='absent' && !match.stage && !match.catalogConflict,'local status changed');
      assert.deepEqual([match.series,match.start,match.radiant,match.dire],[series,start,radiant,dire]);
    }
  }
  const {accounts,registry,sources,archive,decisions}=await readSnapshot(process.env.RESEARCH_DATABASE_URL,
    client=>auditShared(client,rows),{connectionTimeoutMillis:5000,statement_timeout:30000});
  const identity=await currentIdentities(url.href,accounts);
  const result={format:'bo3-league-guard-v1',purpose:'review_only',league:parent.league,parentSha,
    checkedAt:new Date().toISOString(),membershipSha:receipt.sha256,membershipFetchedAt:receipt.fetchedAt,
    registry,sources,archive:{...archive,...identity},decisions};
  await writeFile(destination,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({registry,sources,identity,groups:decisions.length,
    archived:decisions.filter(g=>g.action==='review_archive').length}));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [localPath,members,destination,...extra]=process.argv.slice(2);
  assert(destination && !extra.length);
  const {readFile}=await import('node:fs/promises');
  await run(localPath,JSON.parse(await readFile(members)),destination);
}
