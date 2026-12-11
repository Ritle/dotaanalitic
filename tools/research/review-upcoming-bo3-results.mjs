import {createHash,randomUUID} from 'node:crypto';
import {mkdir,rename,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {verifyValveMapParticipants} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {ArchiveEvidenceClient,OpenDotaClient,OpenDotaError,PostgresProviderBudget,ValvePatchError} from '../../packages/ingestion/dist/index.js';
import {collectBoundSeriesEvidence} from './collect-dl30-playoff-result.mjs';
import {indexValveGraph} from './dl30-valve-results.mjs';
import {unbracketedSeries} from './dl30-playoff-bracket-binding.mjs';
import playoff from './dl30-playoff-bo3-policy.json' with {type:'json'};
import {pathToFileURL} from 'node:url';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {comparisonAccountLinks} from '../../packages/db/dist/comparison-accounts.js';
import {hasBothFives} from './dl30-first-map-lineups.mjs';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {JournalResultService} from '../../apps/api/dist/modules/scenarios/journal-result-service.js';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import {seriesResultsInSnapshot} from '../../apps/api/dist/modules/scenarios/series-journal-result.js';
import {candidateId} from './bo3-player-history-contract.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const validId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

// Recover edition/league from the exact observation used by capture, including v1 snapshots.
function target(row) {
  if (sha(row.snapshot_text) !== row.snapshot_sha256 || !row.schedule || sha(row.schedule) !== row.schedule_sha) return null;
  let snapshot,archive;
  try {snapshot=JSON.parse(row.snapshot_text);archive=JSON.parse(row.schedule);}
  catch {return null;}
  const match = Array.isArray(archive?.data) && archive.data.find(m => m?.providerMatchId === row.id);
  if (!match || match.seriesBestOf !== 3 || match.status !== 'not_started' ||
      snapshot?.format !== 'bo3-private-monitor-v1' || snapshot.model !== candidateId ||
      snapshot.providerMatchId !== row.id || snapshot.readinessId !== row.readiness_id ||
      !archive.source || !snapshot.scheduleSource || snapshot.scheduleSource.payloadSha256 !== archive.source.payloadSha256 ||
      snapshot.scheduleSource.fetchedAt !== archive.source.fetchedAt || snapshot.scheduledAt !== match.scheduledAt ||
      snapshot.stage !== match.tournament?.providerTournamentId || snapshot.edition !== match.eventSeries?.providerEventSeriesId ||
      !validId(match.league?.providerLeagueId) || !Array.isArray(match.opponents) || !Array.isArray(snapshot.teamIds) || snapshot.teamIds.length !== 2 ||
      new Set(snapshot.teamIds).size !== 2 || !same(snapshot.teamIds,match.opponents.map(t => t.providerTeamId)) ||
      !Number.isFinite(snapshot.candidate) || snapshot.candidate < 0 || snapshot.candidate > 1) return null;
  return {snapshot,meeting:{providerMatchId:row.id,leagueId:match.league.providerLeagueId,editionId:snapshot.edition,
    tournamentId:snapshot.stage,teamA:{providerTeamId:snapshot.teamIds[0]},teamB:{providerTeamId:snapshot.teamIds[1]}}};
}

// The registered v1 metric requires exact opening Steam32s. Resolve people separately
// using only identity evidence and owner decisions available before the first map.
export async function compareMonitorOpening(tx,expected,actual,identityCutoff) {
  const selected=expected.map(side=>side.map(p=>p.accountId));
  if (!hasBothFives(selected) || !hasBothFives(actual)) return {status:'opening_unverified'};
  if (selected.every((side,i)=>same(side.toSorted(),actual[i].toSorted()))) {
    return {status:'eligible',openingPlayers:{status:'same_accounts'}};
  }
  const result={status:'opening_accounts_differ'};
  const unresolved={...result,openingPlayers:{status:'unverified'}};
  const ids=[...new Set([...selected.flat(),...actual.flat()])];
  // Account evidence is stored in milliseconds. Owner links keep the SQL cutoff below.
  const at=new Date(identityCutoff).toISOString();
  const evidence=(await readAccountEvidence(tx,ids)).filter(row=>row.fetchedAt<=at);
  const owners=new Map(ids.map(id=>[id,resolveIdentity(evidence,id,at).playerId]));
  if ([...owners.values()].some(id=>!id) ||
      expected.flat().some(p=>owners.get(p.accountId)!==p.playerId)) return unresolved;
  const playerIds=new Set(owners.values());
  const links=await comparisonAccountLinks(tx,[...playerIds],identityCutoff);
  const roots=new Map(links.map(link=>[link.additionalId,link.primaryId]));
  const players=sides=>sides.map(accounts=>accounts.map(id=>roots.get(owners.get(id))??owners.get(id)).sort());
  const wanted=players(selected), played=players(actual);
  if (new Set(wanted.flat()).size!==10 || new Set(played.flat()).size!==10) return unresolved;
  return {...result,openingPlayers:{status:same(wanted,played)?'same_players':'different_lineups',
    identityCutoff,accountLinkIds:links.filter(l=>playerIds.has(l.additionalId)).map(l=>l.id)}};
}

async function opening(tx,id,proof,snapshot) {
  const first = proof.maps[0];
  const {rows:[row]} = await sql`SELECT f.captured_at < least(m.started_at,(game->>'begin_at')::timestamptz) AS early,
      to_char(least(m.started_at,(game->>'begin_at')::timestamptz) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS began,
      to_char((least(m.started_at,(game->>'begin_at')::timestamptz)-interval '1 microsecond')
        AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS identity_cutoff,
      m.radiant_win=(game#>>'{winner,id}'=${snapshot.teamIds[0]}) AS a_radiant,
      r.source_payload->'players' AS players,
      (SELECT jsonb_agg(jsonb_build_array(p.player_slot,p.source_account_id::text) ORDER BY p.player_slot)
       FROM match_players p WHERE p.match_id=m.id) AS slots
    FROM bo3_monitor_forecasts f JOIN matches m ON m.id=${first.matchId}::bigint AND m.is_pro IS TRUE AND m.map_number=1
    JOIN provider_ingest_receipts r ON r.id=${first.outcomeReceiptId}::bigint AND r.canonical_match_id=m.id
    JOIN journal_provider_result_receipts s ON s.id=${proof.receiptId}::bigint AND s.provider_match_id=f.provider_match_id
    CROSS JOIN LATERAL jsonb_array_elements(s.observation_text::jsonb#>'{data,games}') game
    WHERE f.provider_match_id=${id} AND game->>'position'='1' AND game->>'id'=${first.providerGameId}`.execute(tx);
  if (!row) return {status:'opening_unverified'};
  const clock={firstMapAt:row.began};
  if (!row.early) return {...clock,status:'late'};
  if (typeof row.a_radiant !== 'boolean' || row.players?.length !== 10 || row.slots?.length !== 10) return {...clock,status:'opening_unverified'};
  const raw = new Map(row.players.map(p=>[p?.player_slot,String(p?.account_id)]));
  const slots = new Map(row.slots);
  const accounts = offset => Array.from({length:5},(_,i)=>slots.get(offset+i));
  const radiant=accounts(0),dire=accounts(128);
  if (raw.size !== 10 || new Set([...radiant,...dire]).size !== 10 ||
      [...slots].some(([slot,account])=>!validId(account) || raw.get(slot)!==account) ||
      ![...radiant,...dire].every(validId)) return {...clock,status:'opening_unverified'};
  const expected=[snapshot.teamA,snapshot.teamB];
  if (!expected.every(side=>Array.isArray(side) && side.length===5 && side.every(p=>validId(p?.accountId))) ||
      new Set(expected.flat().map(p=>p.accountId)).size!==10) return {...clock,status:'opening_unverified'};
  const actual=row.a_radiant?[radiant,dire]:[dire,radiant];
  return {...clock,...await compareMonitorOpening(tx,expected,actual,row.identity_cutoff)};
}

export async function reviewMonitorResults(db,missing) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    const {rows}=await sql`SELECT f.provider_match_id::text AS id,f.readiness_id::text,f.snapshot_text,f.snapshot_sha256,
        coalesce(s.snapshot_text,p.snapshot_text) AS schedule,coalesce(s.snapshot_sha256,p.snapshot_sha256) AS schedule_sha
      FROM bo3_monitor_forecasts f LEFT JOIN bo3_readiness_observations b ON b.id=f.readiness_id
        AND b.provider_match_id=f.provider_match_id AND b.observed_at<=f.captured_at
      LEFT JOIN upcoming_source_observations s ON s.id=b.schedule_observation_id
      LEFT JOIN upcoming_page_observations p ON p.id=b.page_observation_id ORDER BY f.provider_match_id`.execute(tx);
    const targets=rows.map(target);
    const {rows:owners}=await sql`SELECT id FROM app_users WHERE account_role='owner' AND is_active LIMIT 2`.execute(tx);
    const proofs=owners.length===1 ? await seriesResultsInSnapshot(tx,owners[0].id,targets.filter(Boolean).map(t=>t.meeting)) : new Map();
    const seen=new Set(), conflicts=new Set();
    function keys(p){return ['series:'+p.seriesId,...p.maps.map(m=>'map:'+m.matchId)];}
    for(const p of proofs.values()) if(p.state==='verified') for(const key of keys(p)){
      if(seen.has(key)) conflicts.add(key);
      seen.add(key);
    }
    const items=[], eligible=[];
    for(const [i,row] of rows.entries()){
      const input=targets[i],proof=proofs.get(row.id);
      const item={id:row.id,stage:input?.meeting.tournamentId};
      if(!input){items.push({...item,status:'snapshot_invalid'});continue;}
      if(!proof){items.push({...item,status:owners.length===1?'awaiting_result':'owner_unavailable'});continue;}
      if(proof.state!=='verified'){
        if(missing && proof.state==='provider' && !playoff.slots.includes(row.id) &&
          ['SCOPE_MAPPING_MISSING','SEARCH_INCOMPLETE','SERIES_MAP_MISSING','SERIES_MAP_ORDER_UNVERIFIED','CANONICAL_MAPS_UNVERIFIED'].includes(proof.reason)){
          missing.push({meeting:input.meeting,receiptId:proof.receiptId});
        }
        items.push({...item,status:'unverified',reason:proof.reason??proof.state,receiptId:proof.receiptId});continue;
      }
      if(!proof.seriesId || keys(proof).some(key=>conflicts.has(key))){items.push({...item,status:'binding_conflict'});continue;}
      const checked=await opening(tx,row.id,proof,input.snapshot);
      const winner=proof.scoreA>proof.scoreB;
      items.push({...item,...checked,seriesId:proof.seriesId,receiptId:proof.receiptId,maps:proof.maps,
        winnerTeamId:input.snapshot.teamIds[winner?0:1],score:[proof.scoreA,proof.scoreB]});
      if(checked.status==='eligible') eligible.push({probability:input.snapshot.candidate,teamAWon:winner});
    }
    const {n,correct,accuracyN,ties,accuracy,brier,logLoss}=forecastMetrics(eligible);
    return {format:'bo3-private-monitor-results-v1',model:candidateId,items,metrics:{n,correct,accuracyN,ties,accuracy,brier,logLoss}};
  });
}

// Rotate a small batch across due fixtures. A permanently missing receipt cannot monopolize requests.
export async function refreshMonitorResults(db,service) {
  const {rows}=await sql`SELECT f.provider_match_id::text AS id,floor(extract(epoch FROM now())/900)::bigint AS tick,
      r.observation_text,r.observation_sha256, f.snapshot_text::jsonb->'teamIds' AS teams,
      f.snapshot_text::jsonb->>'stage' AS stage, f.snapshot_text::jsonb->>'edition' AS edition
    FROM bo3_monitor_forecasts f LEFT JOIN LATERAL (
      SELECT recorded_at,observation_text,observation_sha256 FROM journal_provider_result_receipts WHERE provider_match_id=f.provider_match_id
      ORDER BY id DESC LIMIT 1
    ) r ON true WHERE f.deadline<=now() AND (r.recorded_at IS NULL OR r.recorded_at<=now()-interval '15 minutes')
    ORDER BY f.provider_match_id`.execute(db);
  const due=rows.filter(row=>{
    if(!row.observation_text) return true;
    // A corrupted local receipt needs repair before JournalResultService can reuse it.
    if(sha(row.observation_text)!==row.observation_sha256) return false;
    let receipt;
    try {receipt=JSON.parse(row.observation_text);} catch {return false;}
    const data=receipt?.data;
    if(!data || String(data.id)!==row.id || String(data.tournament_id)!==row.stage || String(data.serie_id)!==row.edition) return true;
    if(['canceled','cancelled'].includes(data.status)) return false;
    if(data.status!=='finished') return true;
    if(data.forfeit===true || data.draw===true || data.game_advantage!=null ||
        (Array.isArray(data.games) && data.games.some(g=>g?.forfeit===true))) return false;
    return checkPandaSeriesResult(data,{id:row.id,teamA:row.teams[0],teamB:row.teams[1]},
      receipt.source?.fetchedAt).status!=='verified_provider_result';
  });
  const count=Math.min(6,due.length);
  if(count){
    const start=Number(BigInt(due[0].tick)*6n%BigInt(due.length));
    for(let i=0;i<count;i++) await service.refreshSeries(due[(start+i)%due.length].id);
  }
  return count;
}

function mapClients(db,env){
  const archive=new ArchiveEvidenceClient({maxRequests:5});
  const dir=env.BO3_MONITOR_EVIDENCE_DIR??'.tools/bo3-monitor-valve';
  const rpm=Number(env.OPENDOTA_RPM_BUDGET??45);
  const budget=new PostgresProviderBudget(db,{rpm,daily:Number(env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(env.OPENDOTA_MONTHLY_BUDGET??45000)});
  const openDota=new OpenDotaClient({attempts:1,maxRequests:6,requestsPerMinute:rpm,apiKey:env.OPENDOTA_API_KEY},{budget});
  return {openDota,readLeagueClocks:league=>readMonitorLeagueClocks(openDota,league,dir),
    readIndex:league=>readMonitorValveIndex(archive,league,dir),
    readValveMap:(league,id)=>readMonitorValveMap(archive,league,id,dir)};
}

export async function readMonitorValveIndex(archive,league,dir){
  const {bytes,source}=await archive.getCurrentLeagueGraph(league);
  const digest=sha(bytes),index=indexValveGraph(bytes,{url:source.url,bodySha256:digest,fetchedAt:source.fetchedAt});
  const graph=JSON.parse(bytes);
  if(String(graph.info.league_id)!==league)throw Error('Valve league mismatch');
  if(graph.node_groups.length===0)index.unbracketed=unbracketedSeries(graph.series_infos);
  await archiveBody(dir,bytes,digest);
  return index;
}

export async function readMonitorLeagueClocks(openDota,league,dir){
  const {data,source,rawBody}=await openDota.getLeagueMatches(league);
  if(source.endpoint!=='/leagues/'+league+'/matches' || sha(rawBody)!==source.payloadSha256)throw Error('League match list receipt mismatch');
  const rows=data.map(m=>({match:m.match_id,league:m.leagueid,series:m.series_id,type:m.series_type,
    begin:m.start_time,duration:m.duration,radiant:m.radiant_team_id,dire:m.dire_team_id}));
  const body=JSON.stringify({format:'bo3-opening-clocks-v1',source,rows}),digest=sha(body);
  await archiveBody(dir,body,digest);
  return {fetchedAt:source.fetchedAt,sha256:digest,rows};
}

export async function readMonitorValveMap(archive,league,id,dir){
  const {bytes,encoding,source}=await archive.getCurrentLeagueMap(league,id);
  let map,decoded,raw;
  try{
    map=verifyValveMapParticipants({bytes,encoding,fetchedAt:source.fetchedAt,sourceUrl:source.url},league,id);
    decoded=encoding==='gzip'?gunzipSync(bytes,{maxOutputLength:4*1024*1024}):bytes;
    raw=JSON.parse(decoded);
  }catch{return null;}
  if(map.payloadSha256!==source.payloadSha256 || raw.tourney.series_type!==1 ||
    ![0,1,2].includes(raw.tourney.series_game) || ![2,3].includes(raw.match_outcome) ||
    !Number.isSafeInteger(raw.duration) || raw.duration<=0 ||
    !(Date.parse(map.startedAt)+raw.duration*1000<=Date.parse(source.fetchedAt)))return null;
  await archiveBody(dir,decoded,map.decodedSha256);
  return {id,start:map.startedAt,teams:[map.radiantTeamId,map.direTeamId],
    duration:raw.duration,winner:raw.match_outcome===2?map.radiantTeamId:map.direTeamId,
    position:raw.tourney.series_game+1,players:map.players,sha256:map.decodedSha256,fetchedAt:source.fetchedAt};
}

async function archiveBody(dir,bytes,digest){
  await mkdir(dir,{recursive:true,mode:0o700});
  const temp=join(dir,randomUUID()+'.tmp');
  try{
    await writeFile(temp,bytes,{flag:'wx',mode:0o600});
    await rename(temp,join(dir,digest+'.json'));
  }finally{await rm(temp,{force:true});}
}

export async function runMonitorResults(db,env,clients){
  if(env.PANDASCORE_API_TOKEN) await refreshMonitorResults(db,new JournalResultService(db,env.PANDASCORE_API_TOKEN));
  const missing=[],report=await reviewMonitorResults(db,missing);
  if(!missing.length)return report;
  const {rows:[clock]}=await sql`SELECT floor(extract(epoch FROM now())/900)::bigint AS tick`.execute(db);
  const {meeting,receiptId}=missing[Number(BigInt(clock.tick)%BigInt(missing.length))];
  const {rows:[receipt]}=await sql`SELECT observation_text,observation_sha256 FROM journal_provider_result_receipts
    WHERE id=${receiptId} AND provider_match_id=${meeting.providerMatchId}`.execute(db);
  if(!receipt || sha(receipt.observation_text)!==receipt.observation_sha256)throw Error('Monitor result receipt changed');
  let result;
  try{
    result=await collectBoundSeriesEvidence(db,meeting,JSON.parse(receipt.observation_text),clients??mapClients(db,env));
  }catch(error){
    if(!(error instanceof OpenDotaError || error instanceof ValvePatchError) || error.code==='invalid_configuration')throw error;
    result={slot:meeting.providerMatchId,status:'pending',reason:error.code};
  }
  const updated=result.status==='delivered'?await reviewMonitorResults(db):report;
  return {...updated,mapDelivery:result};
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  const [action='read',...extra]=process.argv.slice(2);
  if(extra.length || !['read','refresh'].includes(action)) throw Error('Expected read or refresh');
  const db=createDatabase(process.env.DATABASE_URL);
  try {console.log(JSON.stringify(action==='read'?await reviewMonitorResults(db):await runMonitorResults(db,process.env)));}
  finally {await db.destroy();}
}
