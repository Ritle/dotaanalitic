import {createHash} from 'node:crypto';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import {parseSource} from '../../packages/ingestion/dist/index.js';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const id = value => /^[1-9]\d{0,18}$/.test(String(value)) && (typeof value==='string' || Number.isSafeInteger(value));
const digest = value => /^[a-f0-9]{64}$/.test(value);
const unique = values => [...new Set(values)];
const latestId = (a,b) => BigInt(a.id)>BigInt(b.id)?-1:BigInt(a.id)<BigInt(b.id)?1:0;
function decoded(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function rosterFor(team, before, archive) {
  const rows = archive.bindings.filter(r=>r.provider_team_id===team && Date.parse(r.recorded_at)<before);
  if(!rows.length) return {reason:'ROSTER_MISSING'};
  if(unique(rows.map(r=>r.owner_user_id)).length!==1) return {reason:'ROSTER_OWNER_AMBIGUOUS'};
  const row = rows.sort((a,b)=>Number(b.revision)-Number(a.revision))[0];
  const req=decoded(row.request), saved=decoded(row.binding);
  if(!Array.isArray(req?.players) || !Array.isArray(saved?.players)) return {reason:'ROSTER_UNVERIFIED'};
  const accounts=req.players.map(p=>p?.accountId).sort();
  if(req.confirmedByOwner!==true || saved.usable!==true || req.teamId!==team || saved.providerTeamId!==team ||
    !digest(req.rosterSha256) || req.rosterSha256!==saved.source?.rosterSha256 ||
    accounts?.length!==5 || !accounts.every(id) || new Set(accounts).size!==5 ||
    JSON.stringify(accounts)!==JSON.stringify(saved.players.map(p=>p?.accountId).sort())) return {reason:'ROSTER_UNVERIFIED'};
  const org = archive.teams.find(t=>t.id===row.team_id)?.opendota_team_id;
  return {accounts,rosterSha256:req.rosterSha256,recordedAt:new Date(row.recorded_at).toISOString(),
    organizationId:id(org)?org:null};
}

function scheduleFor(fixture,start,rows) {
  for(const row of rows.filter(r=>r.cache_key==='schedule' && Date.parse(r.recorded_at)<start &&
    r.snapshot_text.includes(fixture)).sort(latestId)) {
    const snapshot=decoded(row.snapshot_text);
    if(!Array.isArray(snapshot?.data) || sha(row.snapshot_text)!==row.snapshot_sha256) return {reason:'SCHEDULE_INVALID'};
    const matches=snapshot.data.filter(m=>m?.providerMatchId===fixture);
    if(!matches.length) continue;
    if(matches.length!==1 || snapshot.source?.provider!=='pandascore'
      || !(Date.parse(snapshot.source.fetchedAt)<=Date.parse(row.recorded_at))) return {reason:'SCHEDULE_INVALID'};
    return {match:matches[0],sha256:row.snapshot_sha256};
  }
  return {reason:'PRESTART_SCHEDULE_MISSING'};
}

function inspectDetail(row,detail,rosters,game,bracket) {
  const nativeId=String(row.match_id), {source,body}=detail;
  if(typeof body!=='string' || !digest(source?.payloadSha256) || sha(body)!==source.payloadSha256)
    return {reason:'DETAIL_HASH_MISMATCH'};
  let match;
  try { match=parseSource({source,rawBody:Buffer.from(body)},nativeId).match; } catch { /* invalid envelope */ }
  const seriesId=bracket?.providerSeriesId??String(row.series_id);
  if(!match || (match.series_type!==1 && !(bracket && match.series_type==null))
    || (match.series_id!==seriesId && !(bracket && match.series_id==null)) || match.leagueid!==String(row.leagueid)
    || match.lobby_type!==1 || match.start_time!==Number(row.start_time) || match.duration!==Number(row.duration)
    || !((match.start_time+match.duration)*1000<=Date.parse(source.fetchedAt))) return {reason:'DETAIL_METADATA_CONFLICT'};
  const teams=[],reasons=[];
  const slots=match.players?.map(p=>p.player_slot)??[];
  if(slots.length!==10 || unique(slots).length!==10 || unique(match.players.map(p=>p.account_id)).length!==10)
    return {reason:'MAP_SLOTS_INVALID'};
  for(const [side,offset] of [['radiant',0],['dire',128]]) {
    const native=match[side+'_team_id'];
    const accounts=match.players.filter(p=>p.player_slot>=offset && p.player_slot<offset+5).map(p=>p.account_id).sort();
    if(!id(native) || (match[side+'_team']?.team_id!=null && match[side+'_team'].team_id!==native))
      return {reason:'MAP_TEAM_ID_CONFLICT'};
    if(accounts.length!==5 || !accounts.every(id) || unique(accounts).length!==5) return {reason:'MAP_SLOTS_INVALID'};
    const aligned=rosters.filter(r=>r.accounts && r.accounts.every((v,i)=>v===accounts[i]));
    if(aligned.length!==1) {reasons.push('TEAM_ROSTER_UNRESOLVED');continue;}
    if(aligned[0].organizationId && aligned[0].organizationId!==native) {reasons.push('ORGANIZATION_CONFLICT');continue;}
    teams.push({side,openDotaTeamId:native,providerTeamId:aligned[0].providerTeamId});
  }
  if(reasons.length) return {teams,reason:reasons[0],detailSha256:source.payloadSha256};
  if(unique(teams.map(t=>t.providerTeamId)).length!==2 || teams[0].openDotaTeamId===teams[1].openDotaTeamId)
    return {reason:'TEAM_SIDES_CONFLICT'};
  const winner=typeof match.radiant_win==='boolean'?teams[match.radiant_win?0:1].providerTeamId:null;
  if(bracket) {
    const valveMap=bracket.matches[game.position-1];
    if(!teams.every(t=>bracket.teams.includes(t.openDotaTeamId)) || valveMap.duration!==match.duration ||
      teams.find(t=>t.providerTeamId===winner)?.openDotaTeamId!==valveMap.winner)
      return {reason:'VALVE_MAP_CONFLICT'};
  }
  return {teams,winnerTeamId:winner,detailSha256:source.payloadSha256,
    ...(winner!==String(game.winner.id)?{reason:'MAP_WINNER_CONFLICT'}:{})};
}

// Bind the two namespaces using an independently identified first map.
function resolveValveBracket(valve,alias,nativeRows) {
  const first=alias.openDotaFirstMapId,series=alias.openDotaSeriesId;
  const linked=valve.rows.filter(n=>n.providerSeriesId===series || n.mapIds.includes(first));
  if(linked.length!==1) return {reason:'VALVE_SERIES_UNRESOLVED'};
  const [bracket]=linked,ids=new Set(bracket.mapIds);
  const overlaps=row=>row.mapIds.some(id=>ids.has(id));
  const infos=valve.seriesInfos.filter(overlaps);
  if(bracket.reasons.length || bracket.bestOf!==3 || bracket.providerSeriesId!==series || bracket.mapIds[0]!==first ||
    infos.length!==1 || infos[0].seriesId!==series || JSON.stringify(infos[0].mapIds)!==JSON.stringify(bracket.mapIds) ||
    valve.rows.some(n=>n!==bracket && overlaps(n)) || !nativeRows.some(r=>String(r.match_id)===first) ||
    nativeRows.some(r=>!ids.has(String(r.match_id)))) return {reason:'VALVE_MEMBERSHIP_CONFLICT'};
  return {bracket,ids};
}

export function previewBo3Binding(fixture,archive) {
  if(!id(fixture) || typeof fixture!=='string') throw new Error('FIXTURE_ID_INVALID');
  const report={fixture,status:'incomplete',reasons:[],teams:[],maps:[],evidence:archive.evidence};
  const fail=reason=>({...report,reasons:unique([...report.reasons,reason])});
  const receipt=archive.receipts.filter(r=>r.provider_match_id===fixture).sort(latestId)[0];
  if(!receipt) return fail('RESULT_RECEIPT_MISSING');
  if(sha(receipt.observation_text)!==receipt.observation_sha256) return fail('RESULT_RECEIPT_INVALID');
  const {data,source}=decoded(receipt.observation_text)??{};
  if(!data || source?.provider!=='pandascore' || source.endpoint!=='/matches/'+fixture || !digest(source.payloadSha256) ||
    !(Date.parse(source.fetchedAt)<=Date.parse(receipt.recorded_at))) return fail('RESULT_RECEIPT_INVALID');
  report.receiptSha256=receipt.observation_sha256;
  const aliases=archive.aliases.filter(a=>a.pandaScoreMatchId===fixture);
  const alias=aliases.length===1?aliases[0]:null;
  let rows=alias?archive.metadata.filter(r=>String(r.series_id)===alias.openDotaSeriesId):[];
  let bracket;
  if(alias && archive.valve) {
    const selected=resolveValveBracket(archive.valve,alias,rows);
    if(selected.reason) return fail(selected.reason);
    bracket=selected.bracket;
    rows=archive.metadata.filter(r=>selected.ids.has(String(r.match_id)));
    report.valve={...archive.valve.source,nodeId:bracket.nodeId};
  }
  const starts=rows.map(r=>Number(r.start_time)*1000).filter(t=>Number.isSafeInteger(t) && t>0);
  const cutoff=Math.min(Date.parse(data.begin_at),...starts);
  const schedule=scheduleFor(fixture,cutoff,archive.schedules);
  if(schedule.reason) report.reasons.push(schedule.reason);
  const m=schedule.match;
  const scopeId=value=>id(value)?String(value):null;
  report.scope={leagueId:scopeId(data.league_id),editionId:scopeId(data.serie_id),tournamentId:scopeId(data.tournament_id)};
  if(m && (m.seriesBestOf!==3 || m.status!=='not_started' || m.league?.providerLeagueId!==String(data.league_id) ||
    m.eventSeries?.providerEventSeriesId!==String(data.serie_id) || m.tournament?.providerTournamentId!==String(data.tournament_id)))
    return fail('SCHEDULE_SCOPE_CONFLICT');
  report.scheduleSha256=schedule.sha256??null;
  const opponents=m?.opponents??(Array.isArray(data.opponents)?data.opponents.map(o=>({providerTeamId:String(o?.opponent?.id),name:o?.opponent?.name})):[]);
  if(!Array.isArray(opponents) || opponents.length!==2 || !opponents.every(t=>id(t?.providerTeamId))) return fail('SERIES_PARTICIPANTS_CHANGED');
  report.teams=opponents.map(t=>({providerTeamId:t.providerTeamId,name:t.name??null,openDotaTeamId:null}));
  const checked=checkPandaSeriesResult(data,{id:fixture,teamA:opponents[0].providerTeamId,teamB:opponents[1].providerTeamId},source.fetchedAt);
  if(checked.status==='unavailable') return fail(checked.reason);
  if(checked.bestOf!==3) return fail('SERIES_FORMAT_UNSUPPORTED');
  const rosters=opponents.map(t=>({...t,...rosterFor(t.providerTeamId,cutoff,archive)}));
  report.teams=rosters.map(({accounts,...team})=>team);
  report.score=[checked.scoreA,checked.scoreB];
  for(const t of rosters) if(t.reason) report.reasons.push(t.reason);
  const games=checked.providerGameIds.map(key=>data.games.find(g=>String(g.id)===key));
  report.maps=games.map(g=>({position:g.position,providerGameId:String(g.id),openDotaMatchId:null}));
  if(!alias) return fail(aliases.length?'SERIES_CANDIDATE_AMBIGUOUS':'SERIES_CANDIDATE_MISSING');
  if(!id(alias.openDotaSeriesId) || archive.aliases.some(a=>a.openDotaSeriesId===alias.openDotaSeriesId && a.pandaScoreMatchId!==fixture))
    return fail('SERIES_CANDIDATE_CONFLICT');
  report.candidateSeriesId=alias.openDotaSeriesId;
  const scope=archive.scopes.filter(s=>s.pandaLeagueId===String(data.league_id) && s.editionId===String(data.serie_id));
  if(scope.length!==1) return fail('EDITION_MAPPING_UNRESOLVED');
  report.scope.openDotaLeagueId=scope[0].openDotaLeagueId;
  if(bracket && (bracket.leagueId!==report.scope.openDotaLeagueId || bracket.mapIds.length!==games.length ||
    Date.parse(report.valve.fetchedAt)<Date.parse(checked.endedAt))) return fail('VALVE_SERIES_CONFLICT');
  if(rows.length!==games.length) report.reasons.push('MAP_COUNT_MISMATCH');
  const candidateMapIds=new Set(rows.map(r=>String(r.match_id)));
  if(archive.metadata.some(r=>candidateMapIds.has(String(r.match_id)) && String(r.series_id)!==alias.openDotaSeriesId && !(bracket && r.series_id==null)))
    return fail('MAP_SERIES_CONFLICT');
  if(rows.some(r=>!id(r.match_id) || String(r.leagueid)!==scope[0].openDotaLeagueId || (r.series_type!==1 && !(bracket && r.series_type==null)) ||
    !Number.isSafeInteger(Number(r.start_time)) || Number(r.start_time)<=0 || !Number.isSafeInteger(r.duration) || r.duration<=0))
    return fail('MAP_METADATA_INVALID');
  const used=new Set();
  let previousEnd=0;
  for(const [i,g] of games.entries()) {
    const slot=report.maps[i];
    const hits=rows.filter(r=>Number(r.start_time)*1000<Date.parse(g.end_at) &&
      (Number(r.start_time)+r.duration)*1000>Date.parse(g.begin_at));
    if(hits.length!==1) {slot.reason=hits.length?'MAP_INTERVAL_AMBIGUOUS':'MAP_METADATA_MISSING';continue;}
    const row=hits[0],nativeId=String(row.match_id);
    slot.openDotaMatchId=nativeId;
    slot.startDeltaSeconds=Number(row.start_time)-Date.parse(g.begin_at)/1000;
    if(used.has(nativeId) || Number(row.start_time)<previousEnd || (i===0 && nativeId!==alias.openDotaFirstMapId) ||
      (bracket && nativeId!==bracket.mapIds[i]))
      slot.reason='MAP_ORDER_CONFLICT';
    used.add(nativeId);
    previousEnd=Number(row.start_time)+row.duration;
    if(slot.reason) continue;
    const details=archive.details.filter(d=>d.source?.endpoint==='/matches/'+nativeId);
    if(details.length!==1) {slot.reason=details.length?'DETAIL_AMBIGUOUS':'DETAIL_MISSING';continue;}
    Object.assign(slot,inspectDetail(row,details[0],rosters,g,bracket));
  }
  for(const t of report.teams) {
    const matches=report.maps.flatMap(m=>(m.teams??[]).filter(s=>s.providerTeamId===t.providerTeamId));
    const nativeIds=unique(matches.map(s=>s.openDotaTeamId));
    t.matchedMaps=matches.length;
    t.openDotaTeamId=nativeIds.length===1?nativeIds[0]:null;
    if(nativeIds.length>1) report.reasons.push('ORGANIZATION_CONFLICT');
  }
  report.reasons=unique([...report.reasons,...report.maps.flatMap(m=>m.reason?[m.reason]:[])]);
  if(!report.reasons.length) {
    report.status='ready_for_review';
    report.played={startedAt:checked.startedAt,endedAt:checked.endedAt};
    report.bindingSha256=sha(JSON.stringify(report));
  }
  return report;
}
