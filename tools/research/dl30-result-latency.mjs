import assert from 'node:assert/strict';

// Revisions arrive in journal insertion order. A withdrawn or corrected result
// starts a new observation, so its confirmation cannot inherit an old timestamp.
export function measureResultLatency(revisions){
  let resultKey=null;
  let endedAt=null;
  let pandaObservedAt=null;
  let confirmedAt=null;
  let firstWaitReason=null;
  for(const revision of revisions){
    if(revision.status!=='verified_provider_result'){
      resultKey=endedAt=pandaObservedAt=confirmedAt=firstWaitReason=null;
      continue;
    }
    const key=JSON.stringify([revision.winnerTeamId,revision.scoreA,revision.scoreB,revision.providerGameIds]);
    if(key!==resultKey){
      resultKey=key;
      endedAt=revision.endedAt;
      pandaObservedAt=revision.sourceFetchedAt;
      confirmedAt=null;
      firstWaitReason=null;
    }
    if(revision.valveState==='corroborated')confirmedAt??=revision.orderEvidenceAt &&
      Date.parse(revision.orderEvidenceAt)>Date.parse(revision.sourceFetchedAt)?revision.orderEvidenceAt:revision.sourceFetchedAt;
    else if(confirmedAt===null)firstWaitReason??=revision.valveState??'unchecked';
  }
  const latest=revisions.at(-1);
  const elapsed=(start,end)=>{
    const milliseconds=Date.parse(end)-Date.parse(start);
    assert(Number.isFinite(milliseconds) && milliseconds>=0,'invalid BO3 observation chronology');
    return milliseconds;
  };
  return {
    endedAt,
    pandaObservedAt,confirmedAt,firstWaitReason,
    latestState:latest?.valveState??latest?.status??'awaiting_observation',
    endToPandaMs:pandaObservedAt?elapsed(endedAt,pandaObservedAt):null,
    pandaToConfirmationMs:confirmedAt?elapsed(pandaObservedAt,confirmedAt):null
  };
}
