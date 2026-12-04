import assert from 'node:assert/strict';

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
  return {series:0,correct:0,incorrect:0,pending:0,skipped:0,excluded:0,evaluated:0,accuracy:null};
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
  for(const rows of byMeeting.values()){
    const [entry]=rows;
    const status=rows.length===1?forecastStatus(entry):'excluded';
    const lineup=rows.length===1?entry.lineups?.status:null;
    const group=lineup==='matched' || lineup==='account_difference'?lineup:'unconfirmed';
    for(const row of [total,byLineup[group]]){
      row.series++;
      row[status]++;
    }
  }
  for(const row of [total,...Object.values(byLineup)]){
    row.evaluated=row.correct+row.incorrect;
    row.accuracy=row.evaluated?row.correct/row.evaluated:null;
  }
  return {candidateId,specSha256,latestEvidenceAt,total,byLineup};
}
