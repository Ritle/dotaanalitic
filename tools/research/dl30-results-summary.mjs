import assert from 'node:assert/strict';
import {receiptOrderPolicy} from './dl30-receipt-order.mjs';

function forecastStatus(entry){
  if(entry.scoreStatus==='skipped')return 'skipped';
  assert.equal(entry.scoreStatus,'scored');
  if(entry.status==='verified_provider_result' && entry.valveState==='corroborated'){
    if(entry.reason==='TIMELY_CROSSCHECKED_RESULT' && entry.beforeSchedule===true &&
      entry.beforeFirstMap===true && typeof entry.correct==='boolean')return entry.correct?'correct':'incorrect';
    return 'excluded';
  }
  if(['canceled','cancelled'].includes(entry.meetingStatus) ||
    ['SERIES_SCOPE_CHANGED','SERIES_TECHNICAL_OR_ADVANTAGE'].includes(entry.reason))return 'excluded';
  return 'pending';
}

function counts(){
  return {series:0,correct:0,incorrect:0,pending:0,skipped:0,excluded:0,evaluated:0,accuracy:null,
    brierScore:null,brierBaseline:null};
}

function squaredForecastError({teamAProbability:p,winnerTeamId,teamA,teamB}){
  assert(Number.isFinite(p) && p>=0 && p<=1,'Invalid frozen BO3 probability');
  assert(teamA && teamB && teamA!==teamB && [teamA,teamB].includes(winnerTeamId),'Invalid BO3 winner');
  return (p-Number(winnerTeamId===teamA))**2;
}

function seriesDetail(entries,status,lineup){
  const [entry]=entries;
  const name=(row,id)=>row.names?.[id] || id;
  const pairings=entries.map(row=>[name(row,row.teamA),name(row,row.teamB)].join(' — '));
  const detail={meetingId:entry.meetingId,teams:pairings.join(' / '),status,lineup,
    favorite:null,favoriteProbability:null,winner:null,score:null,verifiedAt:null,reasons:[],orderMethod:null,receiptProgress:null};
  if(entries.length!==1)return {...detail,reasons:['MULTIPLE_PAIRINGS']};

  if(entry.status==='verified_provider_result'){
    if(entry.mapOrderPolicy===receiptOrderPolicy){
      detail.orderMethod='opendota_intervals';
      const required=entry.providerGameIds.length;
      assert(required>=2 && required<=3 && Number.isInteger(entry.mapReceipts) &&
        entry.mapReceipts>=0 && entry.mapReceipts<=required);
      detail.receiptProgress={received:entry.mapReceipts,required};
    }else if(entry.valveState==='corroborated' && !entry.mapOrderPolicy)detail.orderMethod='map_durations';
  }

  const probability=entry.teamAProbability;
  if(entry.scoreStatus==='scored' && Number.isFinite(probability) && probability!==0.5){
    const teamAIsFavorite=probability>0.5;
    detail.favorite=name(entry,teamAIsFavorite?entry.teamA:entry.teamB);
    if(status==='correct' || status==='incorrect')
      detail.favoriteProbability=teamAIsFavorite?probability:1-probability;
  }
  if(entry.status==='verified_provider_result' && entry.valveState==='corroborated' &&
    [entry.teamA,entry.teamB].includes(entry.winnerTeamId) && entry.winnerTeamId){
    detail.winner=name(entry,entry.winnerTeamId);
    detail.score={teamA:entry.scoreA,teamB:entry.scoreB};
    detail.verifiedAt=entry.recordedAt??null;
  }

  if(status==='skipped')detail.reasons=entry.scoreReasons?.length?entry.scoreReasons:['SCORE_SKIPPED'];
  else if(status==='pending'){
    const firstMapConflict=entry.meetingStatus==='running' && entry.runningFirstMap?.state==='first_map_binding_conflict';
    detail.reasons=[entry.status==='verified_provider_result'?entry.valveState??'VALVE_CHECK_PENDING':
      firstMapConflict?'first_map_binding_conflict':entry.meetingStatus??entry.reason??'AWAITING_OBSERVATION'];
  }
  else if(status==='excluded')detail.reasons=[entry.reason==='TIMELY_CROSSCHECKED_RESULT'?
    (probability===0.5?'NO_FAVORITE':'VERDICT_UNAVAILABLE'):entry.meetingStatus??entry.reason??'VERDICT_UNAVAILABLE'];
  return detail;
}

// The verifier passes the latest replayed revision for each frozen score. Compare one
// candidate version at a time; a changed pairing under the same meeting ID is ambiguous.
export function summarizeBO3(entries,candidateId,specSha256){
  const selected=entries.filter(e=>e.candidateId===candidateId && e.specSha256===specSha256);
  const byMeeting=Map.groupBy(selected,e=>e.meetingId);
  let latestEvidenceAt=null;
  for(const entry of selected){
    if(entry.sourceFetchedAt && (latestEvidenceAt===null || Date.parse(entry.sourceFetchedAt)>Date.parse(latestEvidenceAt)))
      latestEvidenceAt=entry.sourceFetchedAt;
  }
  const total=counts(),byLineup={matched:counts(),account_difference:counts(),unconfirmed:counts()};
  const matches=[];
  for(const rows of byMeeting.values()){
    const [entry]=rows;
    const status=rows.length===1?forecastStatus(entry):'excluded';
    const lineup=rows.length===1?entry.lineups?.status:null;
    const group=lineup==='matched' || lineup==='account_difference'?lineup:'unconfirmed';
    matches.push(seriesDetail(rows,status,group));
    const error=status==='correct' || status==='incorrect'?squaredForecastError(entry):null;
    for(const row of [total,byLineup[group]]){
      row.series++;
      row[status]++;
      if(error!==null)row.brierScore=(row.brierScore??0)+error;
    }
  }
  for(const row of [total,...Object.values(byLineup)]){
    row.evaluated=row.correct+row.incorrect;
    row.accuracy=row.evaluated?row.correct/row.evaluated:null;
    if(row.evaluated){
      row.brierScore/=row.evaluated;
      row.brierBaseline=0.25;
    }
  }
  return {candidateId,specSha256,latestEvidenceAt,total,byLineup,matches};
}
