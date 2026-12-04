import {captureDl31MapDetails} from '../../tools/research/capture-dl31-map-details.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

export function syntheticRegistrationOptions(scope,report) {
  const pins = {policySha256:sha('test policy'),proposalSha256:sha('test proposal')};
  return {...pins,
    readRegistration:async()=>({receiptSha256:scope.receiptSha256,registeredAt:'2027-01-18T00:00:00.000Z',
      evidence:{format:'dl31-owner-review-v2',firstScheduledAt:'2027-01-20T00:00:00.000Z',openDotaLeagueId:scope.leagueId,
        scheduleSha256:report.scheduleSha256,exclusionUnionSha256:report.exposure.registeredSha256,
        manifest:pins,plannedSeries:report.slots.length,
        slots:report.slots.map(({slot,pandaScoreMeetingId})=>({slot,matchId:pandaScoreMeetingId}))}})};
}

// A deterministic, offline transport for synthetic DL31 sources.
export async function captureSyntheticDetails(scope,collectionDir,report,rawDetails,capturedAt,registration=syntheticRegistrationOptions(scope,report)) {
  return captureDl31MapDetails(scope,collectionDir,{...registration,rpm:45,readTime:async()=>capturedAt,
    providerBudget:{beforeRequest:async()=>{},observe:async()=>{}},
    transport:{now:()=>Date.parse(capturedAt),sleep:async()=>{},
      fetch:async url=>new Response(rawDetails.find(row=>url.pathname==='/api/matches/'+row.matchId).rawBody)}
  });
}
