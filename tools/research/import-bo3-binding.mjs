import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {sql,createDatabase,MatchContextRepository} from '../../packages/db/dist/index.js';
import {IngestionService} from '../../packages/ingestion/dist/index.js';
import {readFirstMapAnchors} from '../../apps/api/dist/modules/scenarios/series-journal-result.js';
import {defaultArchive,loadBindingArchive} from './load-bo3-binding-archive.mjs';
import {previewBo3Binding} from './bo3-binding-preview.mjs';

function requireFact(condition,reason) {
  if(!condition) throw new Error(reason);
}

function reference(archive,endpoint,cutoff) {
  const row=archive.references.filter(r=>r.provider==='opendota' && r.endpoint===endpoint &&
    r.adapter_version==='opendota-provider-v2' && Date.parse(r.fetched_at)<=cutoff)
    .sort((a,b)=>Date.parse(b.fetched_at)-Date.parse(a.fetched_at))[0];
  requireFact(row,'ARCHIVE_REFERENCE_MISSING');
  return {data:JSON.parse(row.source_payload),source:{endpoint,adapterVersion:row.adapter_version,
    payloadSha256:row.payload_sha256,fetchedAt:new Date(row.fetched_at).toISOString()}};
}

async function organization(tx,owner,t,report) {
  const native=t.openDotaTeamId;
  if(t.name) await sql`INSERT INTO teams(opendota_team_id,name) VALUES (${native},${t.name}) ON CONFLICT DO NOTHING`.execute(tx);
  const {rows:[team]}=await sql`SELECT id::text FROM teams WHERE opendota_team_id=${native}`.execute(tx);
  requireFact(team,'TEAM_NAME_MISSING');
  const {rows}=await sql`SELECT decision_id,opendota_team_id::text,revoked_at FROM tournament_history_organizations
    WHERE owner_user_id=${owner} AND panda_team_id=${t.providerTeamId} FOR UPDATE`.execute(tx);
  const active=rows.find(r=>!r.revoked_at);
  if(active) {
    requireFact(active.opendota_team_id===native,'ORGANIZATION_CONFLICT');
    return {id:team.id,decision:active.decision_id};
  }
  requireFact(!rows.some(r=>r.opendota_team_id===native),'ORGANIZATION_REVOKED');
  const {rows:[saved]}=await sql`INSERT INTO tournament_history_organizations
    (owner_user_id,panda_team_id,opendota_team_id,tournament_id,roster_sha256,match_ids)
    VALUES (${owner},${t.providerTeamId},${native},${report.scope.tournamentId},${t.rosterSha256},
      ${report.maps.map(m=>m.openDotaMatchId)}::bigint[]) RETURNING decision_id`.execute(tx);
  return {id:team.id,decision:saved.decision_id};
}

function reviewDecision(team,previousGlobal,previousStage) {
  // Keep the original confirmation when appending a rematch, even if a second
  // source later confirms the same ID. A revoked confirmation cannot be replaced.
  if(previousGlobal || previousStage){
    requireFact(previousStage ? previousStage===team.stageDecision : previousGlobal===team.decision,'PAIR_REVIEW_CONFLICT');
    return [previousGlobal,previousStage];
  }
  return team.stageDecision ? [null,team.stageDecision] : [team.decision,null];
}

export async function saveReview(tx,owner,r,teams,localLeagueId,fetchedAt,prefix='archive:bo3-binding-v1/') {
  const {leagueId,editionId,tournamentId,openDotaLeagueId}=r.scope;
  const [low,high]=[...r.teams].sort((a,b)=>BigInt(a.providerTeamId)<BigInt(b.providerTeamId)?-1:1);
  const member={seriesId:r.candidateSeriesId,fixtureId:r.fixture,bestOf:3,...r.played};
  const ref=prefix+r.fixture;
  const {rows:links}=await sql`SELECT provider_match_id::text fixture,provider_series_id series,match_id::text map
    FROM v1_schedule_result_bindings WHERE owner_user_id=${owner}
    AND (provider_match_id=${r.fixture} OR provider_series_id=${member.seriesId})`.execute(tx);
  requireFact(links.every(l=>l.fixture===r.fixture && l.series===member.seriesId && l.map===r.maps[0].openDotaMatchId),'FIRST_MAP_BINDING_CONFLICT');
  if(links.length) {
    const [teamA,teamB]=r.teams;
    const anchors=await readFirstMapAnchors(tx,owner,{...r.scope,providerMatchId:r.fixture,teamA,teamB});
    requireFact(anchors.length===1 && anchors[0].compatible && anchors[0].leagueId===localLeagueId &&
      anchors[0].teamAId===teams.get(teamA.providerTeamId).id && anchors[0].teamBId===teams.get(teamB.providerTeamId).id,
      'FIRST_MAP_BINDING_CONFLICT');
  }
  const {rows}=await sql`SELECT DISTINCT ON(panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high)
    id::text,revision,members,complete,source_ref,low_org_decision,high_org_decision,low_stage_decision,high_stage_decision,
    covered_from,covered_until,fetched_at,
    (panda_league_id=${leagueId} AND edition_id=${editionId} AND tournament_id=${tournamentId}
     AND panda_team_low=${low.providerTeamId} AND panda_team_high=${high.providerTeamId}) same_scope,
    opendota_league_id::text FROM bo3_pair_reviews WHERE owner_user_id=${owner}
    ORDER BY panda_league_id,edition_id,tournament_id,panda_team_low,panda_team_high,revision DESC`.execute(tx);
  const prior=rows.find(row=>row.same_scope);
  const related=m=>m.fixtureId===member.fixtureId || m.seriesId===member.seriesId;
  requireFact(!rows.some(row=>!row.same_scope && row.members.some(related)),'SERIES_BINDING_CONFLICT');
  const [lowOrg,lowStage]=reviewDecision(teams.get(low.providerTeamId),prior?.low_org_decision,prior?.low_stage_decision);
  const [highOrg,highStage]=reviewDecision(teams.get(high.providerTeamId),prior?.high_org_decision,prior?.high_stage_decision);
  if(prior) {
    requireFact(!prior.complete && prior.source_ref.startsWith(prefix) && prior.opendota_league_id===openDotaLeagueId,'PAIR_REVIEW_CONFLICT');
    const existing=prior.members.filter(related);
    if(existing.length) {
      requireFact(existing.length===1 && Object.entries(member).every(([k,v])=>existing[0][k]===v),'SERIES_BINDING_CONFLICT');
      const {rows:[saved]}=await sql`SELECT id::text,source_sha256 FROM bo3_pair_reviews WHERE owner_user_id=${owner}
        AND panda_league_id=${leagueId} AND edition_id=${editionId} AND tournament_id=${tournamentId}
        AND panda_team_low=${low.providerTeamId} AND panda_team_high=${high.providerTeamId}
        AND source_ref=${ref} ORDER BY revision DESC LIMIT 1`.execute(tx);
      requireFact(saved?.source_sha256===r.bindingSha256,'BINDING_EVIDENCE_CHANGED');
      return {reviewId:saved.id,status:'already_imported'};
    }
  }
  const members=[...(prior?.members??[]),member];
  const {rows:[review]}=await sql`INSERT INTO bo3_pair_reviews(owner_user_id,panda_league_id,edition_id,tournament_id,
    panda_team_low,panda_team_high,low_org_decision,high_org_decision,low_stage_decision,high_stage_decision,opendota_league_id,revision,
    covered_from,covered_until,complete,members,source_ref,source_sha256,fetched_at)
    VALUES (${owner},${leagueId},${editionId},${tournamentId},${low.providerTeamId},${high.providerTeamId},
    ${lowOrg},${highOrg},${lowStage},${highStage},${openDotaLeagueId},${(prior?.revision??0)+1},
    least(${member.startedAt}::timestamptz,${prior?.covered_from??null}::timestamptz),
    greatest(${member.endedAt}::timestamptz,${prior?.covered_until??null}::timestamptz),false,
    ${JSON.stringify(members)}::jsonb,${ref},${r.bindingSha256},
    greatest(${fetchedAt}::timestamptz,${prior?.fetched_at??null}::timestamptz)) RETURNING id::text`.execute(tx);
  return {reviewId:review.id,status:'imported'};
}

// Always read and validate the pinned files again. Neither an edited preview nor
// its digest alone can supply teams, map order, league tier or result labels.
export async function importBo3Binding(db,fixture,expected,archivePath=defaultArchive) {
  const archive=loadBindingArchive(archivePath,true);
  const r=previewBo3Binding(fixture,archive);
  if(r.status!=='ready_for_review') return {status:'refused',fixture,reasons:r.reasons,maps:r.maps};
  if(!expected) return {status:'refused',fixture,reasons:['PREVIEW_SHA_REQUIRED']};
  if(expected!==r.bindingSha256) return {status:'refused',fixture,reasons:['BINDING_EVIDENCE_CHANGED']};
  const receipt=archive.receipts.find(s=>s.provider_match_id===fixture && s.observation_sha256===r.receiptSha256);
  const details=r.maps.map(m=>archive.details.find(d=>d.source.endpoint==='/matches/'+m.openDotaMatchId));
  const times=details.map(d=>Date.parse(d.source.fetchedAt));
  const cutoff=Math.min(...times);
  const heroes=reference(archive,'/heroes',cutoff),leagues=reference(archive,'/leagues',cutoff);
  const league=leagues.data.find(l=>l.leagueid===r.scope.openDotaLeagueId);
  requireFact(league && ['professional','premium'].includes(league.tier),'PRO_LEAGUE_UNVERIFIED');
  return db.transaction().execute(async tx=>{
    const {rows:[target]}=await sql`SELECT current_database() name`.execute(tx);
    requireFact(target.name==='bo3_archive_qa' || /^codex_ingest_[a-f0-9]{12}$/.test(target.name),'ISOLATED_DATABASE_REQUIRED');
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('bo3-archive-import',0))`.execute(tx);
    const {rows:owners}=await sql`SELECT id FROM app_users WHERE account_role='owner' AND is_active FOR SHARE`.execute(tx);
    requireFact(owners.length===1,'QA_OWNER_AMBIGUOUS_OR_MISSING');
    const owner=owners[0].id;
    await sql`INSERT INTO leagues(opendota_league_id,name,tier) VALUES (${league.leagueid},${league.name},${league.tier}) ON CONFLICT DO NOTHING`.execute(tx);
    const {rows:[localLeague]}=await sql`SELECT id::text,tier FROM leagues WHERE opendota_league_id=${league.leagueid}`.execute(tx);
    requireFact(localLeague.tier===league.tier,'LEAGUE_TIER_CONFLICT');
    const teams=new Map();
    for(const team of r.teams) teams.set(team.providerTeamId,await organization(tx,owner,team,r));
    const ids=[...teams.values()].map(t=>t.id);
    const {rows:native}=await sql`SELECT id,league_id::text,team_a_id::text,team_b_id::text,best_of FROM series
      WHERE provider='opendota' AND provider_series_id=${r.candidateSeriesId} FOR UPDATE`.execute(tx);
    let series=native[0];
    if(series) requireFact(native.length===1 && series.league_id===localLeague.id && series.best_of===3 &&
      ids.includes(series.team_a_id) && ids.includes(series.team_b_id),'NATIVE_SERIES_CONFLICT');
    else [series]=(await sql`INSERT INTO series(league_id,team_a_id,team_b_id,provider,provider_series_id,best_of,status)
      VALUES(${localLeague.id},${ids[0]},${ids[1]},'opendota',${r.candidateSeriesId},3,'completed') RETURNING id`.execute(tx)).rows;
    const {rows:[localReceipt]}=await sql`SELECT observation_sha256 FROM journal_provider_result_receipts
      WHERE provider_match_id=${fixture} ORDER BY id DESC LIMIT 1`.execute(tx);
    if(localReceipt) requireFact(localReceipt.observation_sha256===r.receiptSha256,'RESULT_RECEIPT_CONFLICT');
    else await sql`INSERT INTO journal_provider_result_receipts(provider_match_id,observation_text,observation_sha256,terminal,recorded_at)
      VALUES (${fixture},${receipt.observation_text},${r.receiptSha256},${receipt.terminal==='t'},${receipt.recorded_at})`.execute(tx);
    const importer=new IngestionService(tx,{getHeroes:async()=>heroes,getLeagues:async()=>leagues,getMatchSource:async id=>{
      const d=details.find(d=>d.source.endpoint==='/matches/'+id);
      return {rawBody:Buffer.from(d.body),source:d.source};
    }});
    const context=new MatchContextRepository(tx);
    const maps=[];
    for(const [i,map] of r.maps.entries()) {
      const id=map.openDotaMatchId,source=details[i].source;
      const saved=await importer.ingest(id);
      requireFact(['partial','accepted'].includes(saved.status),'MAP_IMPORT_CONFLICT');
      const {rows:[stored]}=await sql`SELECT series_id,map_number FROM matches WHERE id=${id} FOR UPDATE`.execute(tx);
      requireFact(stored && (stored.series_id===series.id || (r.valve && stored.series_id===null)) &&
        (stored.map_number===null || stored.map_number===map.position),'MAP_ORDER_OR_SERIES_CONFLICT');
      if(r.valve) {
        const {rows:disputed}=await sql`SELECT 1 FROM match_field_observations WHERE match_id=${id} AND
          field_name IN ('series_id','context.series_id') AND (review_state='conflict' OR
            (review_state='accepted' AND value<>'null'::jsonb AND value #>> '{}' <>
              CASE WHEN field_name='context.series_id' THEN ${series.id}::text ELSE ${r.candidateSeriesId}::text END)) LIMIT 1`.execute(tx);
        requireFact(!disputed.length,'MAP_SERIES_CONFLICT');
        if(stored.series_id===null) await sql`UPDATE matches SET series_id=${series.id} WHERE id=${id}`.execute(tx);
        await context.append({matchId:id,fact:{field:'series_id',value:series.id},eventAt:null,knownAt:null,
          fetchedAt:r.valve.fetchedAt,availability:'retrospective_fact',earliestStage:'post_match',provider:'valve',
          providerRecordId:r.candidateSeriesId,evidenceRef:'sha256:'+r.valve.sha256,adapterVersion:'valve-league-bracket-v1',reviewState:'accepted'});
      }
      const {rows:conflicts}=await sql`SELECT 1 FROM match_field_observations WHERE match_id=${id} AND field_name='context.map_number'
        AND (review_state='conflict' OR (review_state='accepted' AND value<>to_jsonb(${map.position}::int))) LIMIT 1`.execute(tx);
      requireFact(!conflicts.length,'MAP_ORDER_CONFLICT');
      if(stored.map_number===null) await sql`UPDATE matches SET map_number=${map.position} WHERE id=${id}`.execute(tx);
      await context.append({matchId:id,fact:{field:'map_number',value:map.position},eventAt:null,knownAt:null,
        fetchedAt:r.valve?new Date(Math.max(Date.parse(source.fetchedAt),Date.parse(r.valve.fetchedAt))).toISOString():source.fetchedAt,
        availability:'retrospective_fact',earliestStage:'post_match',provider:r.valve?'pandascore-opendota-valve':'pandascore-opendota',
        providerRecordId:map.providerGameId,evidenceRef:'sha256:'+expected,adapterVersion:'archive-bo3-binding-v1',reviewState:'accepted'});
      const {rows:[{proof}]}=await sql`SELECT verify_training_outcome(${id},date_trunc('milliseconds',clock_timestamp()),'radiant') proof`.execute(tx);
      requireFact(proof.status==='verified' && proof.outcomeReceiptId===saved.receiptId &&
        proof.teamAId===teams.get(map.teams.find(t=>t.side==='radiant').providerTeamId).id &&
        proof.teamBId===teams.get(map.teams.find(t=>t.side==='dire').providerTeamId).id &&
        (proof.teamAWon?proof.teamAId:proof.teamBId)===teams.get(map.winnerTeamId).id,'MAP_OUTCOME_UNVERIFIED');
      maps.push({position:map.position,matchId:id,providerGameId:map.providerGameId,outcomeReceiptId:saved.receiptId});
    }
    const {rows:[total]}=await sql`SELECT count(*)::int n FROM matches WHERE series_id=${series.id}`.execute(tx);
    requireFact(total.n===maps.length,'SERIES_MAP_SET_CONFLICT');
    if(r.valve) times.push(Date.parse(r.valve.fetchedAt));
    const review=await saveReview(tx,owner,r,teams,localLeague.id,new Date(Math.max(...times,Date.parse(receipt.recorded_at))).toISOString());
    return {...review,fixture,seriesId:r.candidateSeriesId,bindingSha256:r.bindingSha256,score:r.score,maps};
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  let db;
  try {
    const {values,positionals}=parseArgs({allowPositionals:true,options:{archive:{type:'string'},expect:{type:'string'}}});
    requireFact(positionals.length===1 && /^[1-9]\d{0,18}$/.test(positionals[0]) &&
      (values.expect===undefined || /^[a-f0-9]{64}$/.test(values.expect)),'INVALID_FIXTURE_OR_PREVIEW_SHA');
    const url=new URL(process.env.BO3_ARCHIVE_DATABASE_URL);
    requireFact(['postgres:','postgresql:'].includes(url.protocol) && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)
      && url.pathname==='/bo3_archive_qa' && !url.search && !url.hash,'ISOLATED_DATABASE_REQUIRED');
    db=createDatabase(url.href);
    const result=await importBo3Binding(db,positionals[0],values.expect,values.archive);
    console.log(JSON.stringify(result,null,2));
    if(result.status==='refused') process.exitCode=2;
  } catch(error) {
    console.error('Импорт не выполнен.',/^[A-Z_]+$/.test(error.message)?error.message:(error.code??'ARCHIVE_IMPORT_FAILED'));
    process.exitCode=1;
  } finally { await db?.destroy(); }
}
