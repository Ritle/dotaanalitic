import {assembleDl31SourceArchive,projectDl31Detail} from '../../tools/research/build-dl31-source-archive.mjs';
import {buildConditionalEvaluationBundle} from '../../tools/research/conditional-evaluation.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {buildDl31EnrollmentInput} from '../../tools/research/prepare-dl31-enrollment-input.mjs';
import {buildDl31FeatureInput} from '../../tools/research/prepare-dl31-feature-input.mjs';
import {sourceFixture} from './conditional-source-binding.mjs';

export async function buildSyntheticDl31Cohort(scope) {
  const {input,archive:template} = sourceFixture();
  const recordedAt = '2027-02-03T00:00:00.000Z';
  const pastLeague = '301';
  const leagueBody = JSON.stringify([scope.leagueId,pastLeague].map(leagueid=>({leagueid,tier:'professional'})));
  const history = {...template,targetMapIds:[],
    leagues:{...template.leagues,rawBody:leagueBody,bodySha256:sha(leagueBody)},
    receipts:template.receipts.filter(row=>template.historyMapIds.includes(row.matchId)).map(row=>{
      const rawBody = JSON.stringify({...JSON.parse(row.rawBody),leagueid:pastLeague});
      return {...row,rawBody,bodySha256:sha(rawBody),originalPayloadSha256:sha(rawBody)};
    })};
  const players = JSON.parse(template.receipts.find(row=>row.matchId===template.targetMapIds[0]).rawBody);
  const mapsById = new Map();
  const series = scope.series.filter(slot=>!slot.technicalNoMaps).map(slot=>{
    const nativeSeriesId = JSON.parse(slot.seriesKey)[1];
    for (const {mapId,startedAt,completedAt} of slot.pandaMapTimes) {
      mapsById.set(mapId,{...players,match_id:mapId,leagueid:scope.leagueId,series_id:nativeSeriesId,
        start_time:Date.parse(startedAt)/1000,duration:(Date.parse(completedAt)-Date.parse(startedAt))/1000});
    }
    return {nativeSeriesId,state:'finished',mapIds:slot.mapIds,completedAt:slot.pandaMapTimes.at(-1).completedAt};
  });
  const maps = scope.playedMapIds.map(id=>mapsById.get(id));
  const details = maps.map(map=>{
    const matchId = map.match_id, rawBody = JSON.stringify(map);
    return projectDl31Detail({matchId,rawBody,observedAt:recordedAt,source:{provider:'opendota',
      adapterVersion:'opendota-provider-v2',endpoint:'/matches/'+matchId,payloadSha256:sha(rawBody),
      fetchedAt:recordedAt,knownAt:null}});
  });
  const {archive} = await assembleDl31SourceArchive(scope,history,details,recordedAt,sha('synthetic DL31 sources'));
  const basis = {identityRevision:'1',warmupFromAtUs:input.cases[0].history.warmupFromAtUs};
  const featureInput = buildDl31FeatureInput(scope,archive,basis,scope.requiredExposure);
  const endpoint = '/leagues/'+scope.leagueId+'/matches';
  const firstBody = JSON.stringify([maps[0]]), finalBody = JSON.stringify(maps);
  const first = {archiveSha256:scope.sourceSha256.firstArchive,registrationSha256:scope.receiptSha256,leagueId:scope.leagueId,
    observedAt:new Date((maps[0].start_time+maps[0].duration)*1000).toISOString(),bodySha256:sha(firstBody)};
  const registerBody = JSON.stringify({format:'reviewed-native-event-register-v1',editionKey:'DreamLeague Season 31',
    leagueId:scope.leagueId,stage:'main_event',closed:true,series});
  const evidence = {format:'dl31-enrollment-evidence-v1',syntheticOnly:true,reportSha256:scope.reportSha256,
    pages:[{sequence:1,status:'captured',endpoint,rawBody:finalBody,fetchedAt:recordedAt,payloadSha256:sha(finalBody)}],
    register:{evidenceRef:'synthetic-reviewed-native-register',reviewedAt:recordedAt,rawBody:registerBody,bodySha256:sha(registerBody)}};
  const enrollmentInput = buildDl31EnrollmentInput(scope,archive,featureInput,first,firstBody,evidence);
  const bundle = buildConditionalEvaluationBundle({enrollmentInput,featureInput,archive,requiredExposure:featureInput.exposure});
  return {archive,featureInput,...bundle};
}
