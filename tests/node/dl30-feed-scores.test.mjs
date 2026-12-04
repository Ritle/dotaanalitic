import assert from 'node:assert/strict';
import test from 'node:test';
import {candidateId,candidateSpecSha,scoreFrozenInput} from '../../tools/research/dl30-feed-scores.mjs';
import {frozenSpec,specSha256} from '../../tools/research/direct-elo-bo3-assessment.mjs';
import {feedHistoryRevision,historyRevision} from '../../tools/research/dl30-shared-history.mjs';
import {sha} from '../../tools/research/research-inputs.mjs';

test('direct whole-series score follows the feature side even with reversed provider order',async()=>{
  const spec=await frozenSpec();
  assert.equal(candidateSpecSha,specSha256);
  const sides=['98','23'].map((providerTeamId,index)=>({providerTeamId,
    players:Array.from({length:5},(_,i)=>({playerId:String(index*10+i+1),accountId:String(index*10+i+50)}))}));
  const input={format:'dl30-feed-bo3-input-v1',forecastIssued:false,status:'ready',candidate:candidateId,reasons:[],sides,
    historyArtifactSha256:historyRevision.artifactSha256,
    meeting:{providerMatchId:'42',seriesBestOf:3,tournament:{providerTournamentId:'22545'},eventSeries:{providerEventSeriesId:'11243'},
      status:'not_started',opponents:[{providerTeamId:'23'},{providerTeamId:'98'}]},
    feature:{status:'ready',syntheticOnly:false,featureSchemaVersion:spec.candidate.featureProfile,fingerprint:'f'.repeat(64),
      features:{eloDifference:400},reasons:[],teamA:sides[0].players,teamB:sides[1].players}};
  const calculate=()=>{const body=JSON.stringify(input);return scoreFrozenInput(body,sha(body));};
  const score=calculate();
  assert.equal(score.teamA,'98');
  assert.equal(score.teamB,'23');
  assert.equal(score.researchTeamAWinProbability,1/(1+0.1));
  assert.equal(score.deployable,false);
  input.historyArtifactSha256='0'.repeat(64);
  assert.throws(calculate,/unregistered BO3 history/);
  input.historyArtifactSha256=feedHistoryRevision.artifactSha256;
  assert.equal(calculate().researchTeamAWinProbability,score.researchTeamAWinProbability);
  assert.throws(()=>scoreFrozenInput(JSON.stringify(input),'0'.repeat(64)),/digest/);
  input.feature.syntheticOnly=true;
  assert.throws(calculate);
  input.feature.syntheticOnly=false;
  input.feature.teamA=sides[1].players;
  assert.throws(calculate);
  input.feature.teamA=sides[0].players;
  input.reasons=input.feature.reasons=['INSUFFICIENT_PLAYER_HISTORY'];
  input.status=input.feature.status='unavailable';
  input.feature.features=null;
  const skipped=calculate();
  assert.equal(skipped.researchTeamAWinProbability,null);
  assert.deepEqual(skipped.reasons,input.reasons);
});
