// Offline, post-window check of the pinned PC1 captures. Never use application or PC2 receipt IDs here.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {createDatabase,OutcomeVerifier,sql} from '../../packages/db/dist/index.js';
import {HeroesSchema,LeaguesSchema,IngestionService,parseSource,classifyLeague} from '../../packages/ingestion/dist/index.js';
import {checkCanonicalMaps} from '../../apps/api/dist/modules/scenarios/series-journal-result.js';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import {inspectMatch} from '../../scripts/lib/match-quality.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {indexValveGraph} from './dl30-valve-results.mjs';
import {valveMembershipSource} from './series-membership-core.mjs';
import {verifyOrderReceipts,receiptOrderPolicy} from './dl30-receipt-order.mjs';
import {readVerifiedMaps} from './dl30-playoff-result-reader.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {reconcilePlayoffSlot,study} from './reconcile-dl30-playoff-bo3.mjs';
import {readSharedH2Reservation,buildSharedH2Membership,saveSharedH2Membership} from './dl30-h2-shared-membership.mjs';
import {readExclusionIntake} from './receive-dl30-h2-exclusions.mjs';
import {reviewedBindings,dl30Revision} from './dl30-playoff-exposure.mjs';
import mapping from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};

const database='dota_dl30_pc1_receipts_20261219';
const archiveSha='81ede598cca50324be0f0b4ffd253d8f21a7b4c985d937958517845b6b4e9dbf';
const finalSha='404cffa613fff87cf76a8cd522f304e582bb8d83b8451308c8175b0ef80cfffd';
export function requireAuditDatabase(connection) {
  const url=new URL(connection);
  assert(url.protocol==='postgresql:' || url.protocol==='postgres:');
  assert(url.hostname==='127.0.0.1' && url.port==='55440' && url.pathname==='/'+database &&
    !url.search && !url.hash,'isolated_database_required');
}

export function checkDetail(m,row,seriesId,id) {
  assert(row.match_id===id && String(m.match_id)===id && row.series_id===seriesId &&
    String(m.series_id)===seriesId && m.series_type===1,'native_series_mismatch');
  assert(row.leagueid===mapping.league && String(m.leagueid)===mapping.league &&
    classifyLeague(row.tier)===true && m.lobby_type===1 && row.lobby_type===1,'pro_scope_mismatch');
  assert(row.radiant_team_id===String(m.radiant_team_id) && row.dire_team_id===String(m.dire_team_id) &&
    row.radiant_win===m.radiant_win && typeof m.radiant_win==='boolean' &&
    m.start_time===row.start_time && m.duration===row.duration && m.duration>0,'outcome_mismatch');
  const {flags}=inspectMatch(m,id);
  assert(flags.identity_10 && flags.teams_2,'missing_slots_or_teams');
  const slots=m.players.map(p=>[p.player_slot,String(p.account_id)]).sort((a,b)=>a[0]-b[0]);
  assert.deepEqual(slots,row.players,'slot_mismatch');
  return {draft:flags.draft_structurally_consistent,heroes:flags.heroes_10_unique};
}

export function checkSeriesOrder(row,node,rows) {
  assert(node?.complete && node.seriesId===row.seriesId && [2,3].includes(row.mapIds.length),'incomplete_native_series');
  assert.deepEqual(row.mapIds,node.matches.map(m=>m.id),'valve_order_changed');
  assert.deepEqual(row.mapIds,rows.map(m=>m.match_id),'explorer_order_changed');
}

function pinned(file,digest) {
  const bytes=readFileSync(file);
  assert.equal(sha(bytes),digest,'archive_digest_mismatch');
  return JSON.parse(bytes);
}

export function inputs(dir,details,identity) {
  const groups=reviewedBindings();
  const ids=['heroes','leagues',...groups.flatMap(g=>g.mapIds)];
  const files=ids.map(id=>[id,readFileSync(join(details,id+'.json'))]);
  assert.equal(sha(JSON.stringify(files.map(([id,b])=>[id,sha(b)]))),archiveSha,'protocol_archive_changed');
  const sources=new Map(files.map(([id,b])=>[id,JSON.parse(b)]));
  for(const [id,schema] of [['heroes',HeroesSchema],['leagues',LeaguesSchema]]) {
    const obs=sources.get(id);
    assert(obs.source.endpoint==='/'+id && sha(obs.rawBody)===obs.source.payloadSha256);
    obs.data=schema.parse(JSON.parse(obs.rawBody));
  }
  const leagues=sources.get('leagues').data.filter(l=>l.leagueid===mapping.league);
  assert(leagues.length===1 && classifyLeague(leagues[0].tier)===true,'unverified_league');
  const records=pinned(join(dir,'receipts.json'),'dc5826e61c223063fadbecb6fac873c52337360da8d013cf0fb91e4ab4e08ca3');
  const {owners}=verifiedLinks(pinned(identity,policy.identitySha));
  const [page]=pinned(join(dir,'panda/manifest.json'),'ce8856b292a68176639ee8f1ff68e88db05722be763d632f8b29376cd143b89f').pages;
  const fixtures=pinned(join(dir,'panda',page.bodySha256+'.json'),page.bodySha256);
  const valve=pinned(join(dir,'valve.json'),'38676d010fd87c6dedceac4037ab7d1aef938facfc43119e2942fa39e75536e2');
  const {nodes}=indexValveGraph(Buffer.from(valve.body),{...valve,bodySha256:valve.sha256});
  const explorer=pinned(join(dir,'od.json'),'d22c71d72c317e1b61a3b59d1dacf4c8920df01e986b8f58228de9f5592476ad');
  const native=Map.groupBy(JSON.parse(explorer.body).rows,m=>m.series_id);
  const series=groups.map(group=>{
    const {slot,seriesId,mapIds}=group;
    const receipt=records['pc2-dl30-playoff-bo3-'+slot+'.json'];
    const snapshot=receipt && readFileSync(join(dir,receipt.data.privateSha256+'.json'));
    const match=fixtures.find(m=>String(m.id)===slot);
    assert(String(match.tournament_id)===policy.stage && String(match.serie_id)===policy.edition &&
      match.number_of_games===3 && match.league_id===4125,'unexpected_fixture');
    const teamIds=receipt?.data.teamIds??match.opponents.map(t=>String(t.opponent.id));
    const [teamA,teamB]=teamIds;
    const played=checkPandaSeriesResult(match,{id:slot,teamA,teamB},page.fetchedAt);
    assert.equal(played.status,'verified_provider_result','provider_result_unverified');
    const games=played.providerGameIds.map(id=>match.games.find(g=>String(g.id)===id));
    const rowSet=native.get(seriesId),matches=nodes.filter(n=>n.seriesId===seriesId);
    assert.equal(matches.length,1,'ambiguous_series');
    const [node]=matches;
    checkSeriesOrder(group,node,rowSet);
    assert(teamIds.every(t=>node.teams.includes(mapping.teams[t])),'unexpected_pair');
    const maps=mapIds.map((id,i)=>{
      const obs=sources.get(id), {match:m,source}=parseSource(obs,id);
      assert(m && Date.parse(source.fetchedAt)<=Date.now(),'invalid_detail');
      const flags=checkDetail(JSON.parse(obs.rawBody),rowSet[i],seriesId,id);
      return {id,m,flags,protocol:{id,provider:'opendota',league:m.leagueid,teams:[m.radiant_team_id,m.dire_team_id],
        winner:m.radiant_win?m.radiant_team_id:m.dire_team_id,duration:m.duration,start:new Date(m.start_time*1000).toISOString(),
        fetchedAt:source.fetchedAt,sha256:source.payloadSha256}};
    });
    assert.equal(verifyOrderReceipts(node,games,{policy:receiptOrderPolicy,receipts:maps.map(m=>m.protocol)}),'matched',slot);
    const firstMapAt=new Date(Math.min(Date.parse(games[0].begin_at),Date.parse(maps[0].protocol.start))).toISOString();
    assert.equal(firstMapAt,group.firstAt,'changed_first_map_start');
    return {slot,seriesId,teamIds,games,maps,firstMapAt,input:{slot,receipt,snapshot,owners,match,fetchedAt:page.fetchedAt}};
  });
  // The registration targets seven BO3 only. The league page also contains one BO5
  // in the same window. Keep its actual receipts for denominator verification only.
  const [final]=valveMembershipSource(Buffer.from(valve.body),{...valve,file:'graph'},'graph').rows
    .filter(n=>n.providerSeriesId==='1178900');
  assert(final.bestOf===5 && final.leagueId===mapping.league && !final.reasons.length && final.mapIds.length===5);
  const finalFiles=final.mapIds.map(id=>[id,readFileSync(join(details,id+'.json'))]);
  assert.equal(sha(JSON.stringify(finalFiles.map(([id,b])=>[id,sha(b)]))),finalSha,'final_archive_changed');
  const fixture=fixtures.find(m=>m.id===1847966);
  const teamIds=fixture.opponents.map(t=>String(t.opponent.id));
  const checked=checkPandaSeriesResult(fixture,{id:String(fixture.id),teamA:teamIds[0],teamB:teamIds[1]},page.fetchedAt);
  assert(checked.status==='verified_provider_result' && checked.bestOf===5 && checked.providerGameIds.length===5 &&
    String(fixture.tournament_id)===policy.stage && teamIds.every(t=>final.teams.includes(mapping.teams[t])));
  const games=checked.providerGameIds.map(id=>fixture.games.find(g=>String(g.id)===id));
  const maps=finalFiles.map(([id,b],i)=>{
    const obs=JSON.parse(b),{match:m,source}=parseSource(obs,id);
    const v=final.matches[i];
    assert(m && m.series_id===final.providerSeriesId && m.series_type===2 && m.leagueid===mapping.league &&
      m.lobby_type===1 && m.duration===v.duration && v.id===id && typeof m.radiant_win==='boolean' &&
      final.teams.every(t=>[m.radiant_team_id,m.dire_team_id].includes(t)) &&
      (m.radiant_win?m.radiant_team_id:m.dire_team_id)===v.winner,'final_conflict');
    sources.set(id,obs);
    return {id,m,protocol:{sha256:source.payloadSha256,fetchedAt:source.fetchedAt}};
  });
  const context={seriesId:final.providerSeriesId,slot:'1847966',maps,teamIds,games,bestOf:5};
  return {series,context,league:leagues[0],provider:{getHeroes:()=>sources.get('heroes'),getLeagues:()=>sources.get('leagues'),
    getMatchSource:id=>sources.get(id)}};
}

// The isolated database has no application owner. Bind only the native series
// and map positions proved by all three archives, without creating owner decisions.
async function ingest(tx,archive) {
  const {league,provider}=archive,series=[...archive.series,archive.context];
  const {rows:[db]}=await sql`SELECT current_database() name, inet_server_port() port, now() AS at`.execute(tx);
  assert(db.name===database && db.port===55440 && db.at>=new Date(policy.captureEndsBefore),'wrong_database_or_window');
  const {rows:[scope]}=await sql`SELECT EXISTS(SELECT 1 FROM app_users) OR
    EXISTS(SELECT 1 FROM matches WHERE NOT(id=ANY(${series.flatMap(s=>s.maps.map(m=>m.id))}::bigint[]))) AS foreign_data`.execute(tx);
  assert(!scope.foreign_data,'non_isolated_database');
  const importer=new IngestionService(tx,provider);
  await sql`INSERT INTO leagues(opendota_league_id,name,tier) VALUES (${league.leagueid},${league.name},${league.tier})
    ON CONFLICT DO NOTHING`.execute(tx);
  const receipts=new Map();
  for(const {seriesId,maps,bestOf=3} of series) {
    const first=maps[0].m;
    for(const side of ['radiant','dire']) {
      const team=first[side+'_team'];
      assert(team?.name && team.team_id===first[side+'_team_id'],'team_details_missing');
      await sql`INSERT INTO teams(opendota_team_id,name,tag) VALUES(${team.team_id},${team.name},${team.tag??null})
        ON CONFLICT DO NOTHING`.execute(tx);
    }
    await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of,status)
      SELECT l.id,a.id,b.id,'opendota',${seriesId},${bestOf},'completed' FROM leagues l, teams a, teams b
      WHERE l.opendota_league_id=${league.leagueid} AND a.opendota_team_id=${first.radiant_team_id}
      AND b.opendota_team_id=${first.dire_team_id}
      AND NOT EXISTS(SELECT FROM series WHERE provider='opendota' AND provider_series_id=${seriesId})`.execute(tx);
    for(const [index,{id}] of maps.entries()) {
      const saved=await importer.ingest(id);
      assert(['accepted','partial'].includes(saved.status),'rejected_map_'+id);
      await sql`UPDATE matches SET map_number=${index+1} WHERE id=${id} AND map_number IS NULL`.execute(tx);
      receipts.set(id,saved.receiptId);
    }
    const {rows}=await sql`SELECT m.id::text FROM matches m JOIN series s ON s.id=m.series_id
      WHERE s.provider='opendota' AND s.provider_series_id=${seriesId} AND s.best_of=${bestOf} ORDER BY m.map_number`.execute(tx);
    assert.deepEqual(rows.map(r=>r.id),maps.map(m=>m.id),'stored_series_mismatch');
  }
  return receipts;
}

async function verify(tx,series,receipts) {
  const {rows:[{at}]}=await sql`SELECT date_trunc('milliseconds',now()) AS at`.execute(tx);
  const verifier=new OutcomeVerifier(tx),results=[];
  for(const {slot,seriesId,maps,teamIds,input,games,firstMapAt} of series) {
    const evidence=[];
    for(const {id,protocol} of maps) {
      const proof=await verifier.verifyProMap({matchId:id,snapshotAt:at.toISOString(),teamASide:'radiant'});
      assert.equal(proof.status,'verified','outcome_unverified_'+id+'_'+proof.reasons?.join('_'));
      assert(proof.outcomeReceiptId===receipts.get(id) && proof.sourceEvidence.payloadSha256===protocol.sha256,
        'receipt_changed');
      evidence.push({matchId:id,outcomeReceiptId:proof.outcomeReceiptId});
    }
    const rows=await readVerifiedMaps(tx,{seriesId,maps:evidence},teamIds);
    assert(rows?.every(r=>r.lineup),'missing_canonical_lineups');
    const order=checkCanonicalMaps(games.map(g=>({id:String(g.id),winnerA:String(g.winner.id)===teamIds[0],
      begin:g.begin_at,end:g.end_at})),rows.map(m=>({...m,began:new Date(m.began),ended:new Date(m.ended)})));
    assert.equal(order.state,'verified','canonical_order_conflict');
    if(slot==='1847966') {
      assert(!input && seriesId==='1178900' && rows.length===5);
      continue;
    }
    const decision=reconcilePlayoffSlot({...input,canonical:{meetingId:slot,seriesId,teamIds,maps:rows}});
    results.push({slot,seriesId,forecast:decision.status,reason:decision.reason??null,
      maps:maps.map(({id,flags,protocol})=>({id,...flags,payloadSha256:protocol.sha256,fetchedAt:protocol.fetchedAt})),
      h2Membership:{seriesId,firstMapAt,maps:evidence.map(m=>({matchId:m.matchId,receiptId:m.outcomeReceiptId}))}});
  }
  return results;
}

async function run() {
  const [dir,details,identity]=process.argv.slice(2);
  assert(process.argv.length===5 && process.env.RESEARCH_DATABASE_URL,'expected_archive_details_and_identity');
  requireAuditDatabase(process.env.DATABASE_URL);
  const archive=inputs(dir,details,identity);
  const registry=new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL,connectionTimeoutMillis:6000,
    statement_timeout:30000,options:'-c default_transaction_read_only=on'});
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    await registry.connect();
    const reservation=await readSharedH2Reservation(registry);
    const receipts=await db.transaction().setIsolationLevel('serializable').execute(tx=>ingest(tx,archive));
    const results=await db.transaction().setIsolationLevel('repeatable read')
      .execute(tx=>verify(tx,[...archive.series,archive.context],receipts));
    const {inventory,snapshot}=await readExclusionIntake(registry);
    assert(inventory && snapshot.revisions.includes(dl30Revision),'exclusions_missing');
    const membership=buildSharedH2Membership(reservation,results,inventory);
    const root='.tools/dl30-receipt-audit/pc1/';
    const saved=await saveSharedH2Membership(root+'membership',membership);
    const report={format:'dl30-pc1-native-receipts-v1',database,study,archiveSha,source:'pc1_post_window_replay',
      finalSha,contextOnly:archive.context.maps.map(m=>m.id),reservationSha256:reservation.sha256,
      revisionsSha256:sha(JSON.stringify(snapshot.revisions)),
      membershipSha256:saved.sha256,scoringAllowed:false,activationAllowed:false,
      results:results.map(({h2Membership,...row})=>({...row,h2:membership.rows.find(r=>r.slot===row.slot)?.status??'outside_reservation'}))};
    const bytes=Buffer.from(JSON.stringify(report,null,2)+'\n');
    const {publishArchiveBytes}=await import('./capture-dl30-swiss-final-pages.mjs');
    const path=root+sha(bytes)+'.json';
    await publishArchiveBytes(path,bytes);
    console.log(JSON.stringify({path,membership:saved,verifiedMaps:receipts.size-report.contextOnly.length,
      series:results.length,contextMaps:report.contextOnly.length}));
  } finally {await registry.end();await db.destroy();}
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  run().catch(error=>{
    console.error(/^[a-zA-Z0-9_]+$/.test(error.message)?error.message:error.code??'dl30_receipt_failure',
      error.stack?.split('\n').find(line=>line.includes('dl30-pc1-receipts.mjs:'))?.match(/mjs:\d+:\d+/)?.[0]??'');
    process.exitCode=1;
  });
}
