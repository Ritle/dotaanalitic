import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pinned,sha} from './research-inputs.mjs';
import {linkSeriesResult,resolveSeriesClocks,tournamentId} from './dl30-feed-results.mjs';
import {buildValveIndex,selectValveEvidence} from './dl30-valve-results.mjs';
import {candidateId,candidateSpecSha} from './dl30-feed-scores.mjs';
import {readDl30Revisions,summarizeDl30Records} from './read-dl30-journal.mjs';
import {researchBO3Statuses,researchBO3Methods,researchBO3Reason} from '../../packages/contracts/dist/journal/research-bo3.js';
import {measureResultLatency} from './dl30-result-latency.mjs';

const showLineups=process.argv.length===3 && process.argv[2]==='--lineups';
const showSummary=process.argv.length===3 && process.argv[2]==='--summary';
const showLatency=process.argv.length===3 && process.argv[2]==='--latency';
if(process.argv.length>2 && !showLineups && !showSummary && !showLatency){
  const [mode,path,digest,...options]=process.argv.slice(2);
  const fallbackPath=options.at(-2)==='--round1-fallback'?options.pop():null;
  if(fallbackPath)options.pop();
  const [flag,source,indexDigest]=options;
  assert(mode==='--replay-page' && path && /^[a-f0-9]{64}$/.test(digest) &&
    (options.length===0 || flag==='--valve-receipts' && options.length===2 ||
      flag==='--valve-index' && options.length===3 && /^[a-f0-9]{64}$/.test(indexDigest)),
    'Usage: verify-dl30-feed-results.mjs [--summary | --lineups | --latency | --replay-page PAGE SHA256 [--valve-receipts DIR | --valve-index FILE SHA256] [--round1-fallback AUDIT]]');
  const {format,page}=JSON.parse(await readFile(path,'utf8'));
  assert.equal(format,'dl30-round1-panda-timing-v1');
  assert.equal(page.path,'/tournaments/'+tournamentId+'/matches?sort=id&per_page=100&page=1');
  assert.equal(sha(page.raw),digest);
  assert.equal(page.sha256,digest);
  const data=JSON.parse(page.raw);
  assert.equal(data.length,Number(page.total));
  assert(data.length<=100 && new Set(data.map(m=>String(m.id))).size===data.length);
  const finished=data.filter(m=>m.status==='finished');
  let index=null;
  if(flag==='--valve-receipts')index=await buildValveIndex(source);
  if(flag==='--valve-index'){
    const bytes=await readFile(source);
    assert.equal(sha(bytes),indexDigest);
    index=JSON.parse(bytes);
    assert.equal(index.format,'dl30-valve-results-index-v1');
    assert(Array.isArray(index.nodes));
  }
  const audit=fallbackPath?await pinned(fallbackPath,'131715a6560fa6bdbccfb351e9d1eef81418c245dfffb14af4e2bce207015049'):null;
  if(audit)assert(index && audit.league==='20635' && audit.format==='dl30-round1-fallback-audit-v1');
  const results=await Promise.all(finished.map(async match=>{
    const [teamA,teamB]=match.opponents.map(t=>String(t.opponent.id));
    const score={meetingId:String(match.id),teamA,teamB,status:'skipped',researchTeamAWinProbability:null};
    const target={score,witness:null,deadline:null};
    const provider=linkSeriesResult(target,match,page.fetchedAt);
    const archivedClock=audit?node=>{
      const first=node.matches[0];
      const row=audit.rows.find(r=>r.mapId===first.id && r.meetingId===score.meetingId);
      if(!row)return null;
      const {openDota:d,valve}=row;
      assert(d.complete && d.matchingResult && d.durationMatches && valve.nodeId===node.nodeId);
      return {id:row.mapId,provider:'opendota',league:audit.league,teams:valve.teamIds,winner:valve.winnerTeamId,
        start:new Date(Date.parse(d.endedAt)-1000*valve.duration).toISOString(),
        duration:valve.duration,fetchedAt:d.fetchedAt,sha256:d.sha};
    }:null;
    const link=index?await resolveSeriesClocks(provider,target,match,selectValveEvidence(index,data,score),null,archivedClock):provider;
    return {meetingId:score.meetingId,status:link.status,valveState:link.valveState,clockDetailSource:link.clockDetailSource,
      firstMapAt:link.firstMapAt,winnerTeamId:link.winnerTeamId,correct:link.correct};
  }));
  console.log(JSON.stringify({mode:'archive',fetchedAt:page.fetchedAt,total:data.length,finished:finished.length,results}));
  process.exit(0);
}
const {latest,histories,revisions,records}=await readDl30Revisions(process.env.RESEARCH_DATABASE_URL,showLatency);
const entries=records.map(({entry})=>entry);
if(showLatency){
  const selected=[...latest].filter(([, {entry}])=>entry.candidateId===candidateId && entry.specSha256===candidateSpecSha);
  const meetings=Map.groupBy(selected,([, {entry}])=>entry.meetingId);
  const matches=[...meetings].map(([meetingId,records])=>{
    if(records.length!==1)return {meetingId,status:'ambiguous_pairing'};
    const [[scoreId,{entry}]]=records;
    const {teamA,teamB,names}=entry;
    return {meetingId,teams:[names[teamA]||teamA,names[teamB]||teamB],
      ...measureResultLatency(histories.get(scoreId))};
  });
  console.log(JSON.stringify({candidateId,revisions,matches}));
  process.exit(0);
}
const summary=summarizeDl30Records(records);
if(showSummary){
  console.log('DreamLeague · исследовательские предматчевые оценки BO3 · '+summary.candidateId);
  console.log('Последнее наблюдение с сохранённой ревизией · '+(summary.latestEvidenceAt??'ещё нет'));
  const groups=[['Все серии',summary.total],['Обе пятёрки совпали',summary.byLineup.matched],
    ['Есть расхождение аккаунтов',summary.byLineup.account_difference],['Пятёрки не сверены',summary.byLineup.unconfirmed]];
  const percent=new Intl.NumberFormat('ru-RU',{style:'percent',maximumFractionDigits:1});
  const metric=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:4});
  console.table(groups.map(([name,r])=>({'Составы на карте 1':name,'Серий':r.series,'Оценено':r.evaluated,
    'Верно':r.correct,'Ошибок':r.incorrect,'Точность':r.accuracy===null?'—':percent.format(r.accuracy),
    'Brier модели':r.brierScore===null?'—':metric.format(r.brierScore),
    'Brier ориентира 50%':r.brierBaseline===null?'—':metric.format(r.brierBaseline),
    'Ожидают проверки':r.pending,'Без прогноза':r.skipped,'Исключено':r.excluded})));
  if(summary.matches.length){
    console.table(summary.matches.map(match=>({'Серия':match.meetingId,'Команды':match.teams,
      'Фаворит модели':match.favorite??'—',
      'Шанс фаворита':match.favoriteProbability===null?'—':percent.format(match.favoriteProbability),
      'Победитель BO3':match.winner??'—','Прогноз':researchBO3Statuses[match.status],
      'Сверка порядка':researchBO3Methods[match.orderMethod]??'—',
      'Протоколы':match.receiptProgress?match.receiptProgress.received+'/'+match.receiptProgress.required:'—',
      'Причина':match.reasons.map(researchBO3Reason).join(', ')||'—'})));
  }
}else if(showLineups){
  const labels={expected_unavailable:'Нет сохранённой пятёрки',awaiting_first_map_evidence:'Ожидается подтверждение карты',
    actual_unavailable:'Нет полного протокола',conflicting_receipts:'Расхождение протоколов'};
  const earlyLabels={provider_first_map_pending:'PandaScore ещё не подтвердил карту 1',
    native_first_map_pending:'Ожидается карта 1 в сетке Valve',graph_pending:'Ожидается сетка Valve',
    pair_ambiguous:'Неоднозначная пара команд',team_binding_missing:'Нет привязки команд',
    first_map_detail_pending:'Ожидается протокол карты 1',first_map_clock_conflict:'Расхождение времени карты',
    first_map_binding_conflict:'Расхождение сведений о карте',first_map_detail_conflict:'Расхождение протоколов'};
  console.table(entries.flatMap(e=>[e.teamA,e.teamB].map(teamId=>{
    const team=e.lineups?.teams?.find(t=>t.teamId===teamId);
    return {'Серия':e.meetingId,'Команда':e.names[teamId]??teamId,'Карта 1':e.lineups?.mapId??'',
      'Состав карты 1':team?(team.actualOnly.length?'Отличаются аккаунты':'Совпали все 5'):
        (e.lineups?.status==='awaiting_first_map_evidence'?earlyLabels[e.runningFirstMap?.state]:null) ??
        labels[e.lineups?.status]??'Сверка ещё не записана',
      'Только в ожидаемой пятёрке':team?.expectedOnly.join(', ')??'','Только на карте':team?.actualOnly.join(', ')??''};
  })));
}else{
  console.log(JSON.stringify({series:entries.length,revisions,providerVerified:entries.filter(r=>r.status==='verified_provider_result').length,
    corroborated:entries.filter(r=>r.valveState==='corroborated').length,summary,entries:entries.map(({names,...entry})=>entry)}));
}
