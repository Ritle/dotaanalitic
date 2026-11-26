import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {SERIES_RELEASE_SCOPE} from './series-release-scope.mjs';

const root = new URL('../../',import.meta.url);
const evidence = 'docs/evidence/s3-09-direct-elo-bo3-spec.json';
const parentPolicy = 'tools/research/series-validation-policy.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** Research scores, conditional on the validated pre-series feature builder result. */
export function scoreDirectEloBO3(bestOf,result) {
  assert.equal(bestOf,3,'BO3 required');
  if (result.status==='unavailable') {
    assert(result.features===null && result.reasons.length>0,'invalid feature exclusion');
    return null;
  }
  assert.equal(result.status,'ready','unknown feature status');
  const directElo = eloLink(result.features.eloDifference);
  return {directElo,iidBO3:seriesCandidateProbability(directElo,3),constant:0.5};
}

export async function specification() {
  const bytes = await readFile(new URL(parentPolicy,root));
  const parentSha256 = digest(bytes);
  assert.equal(parentSha256,'2c3e6dbabac4301329c022af637050d3dff1ada81a662ce41dc4272d1a57edaa','parent evaluation policy changed');
  const parent = JSON.parse(bytes);
  const {baselineGate,...commonGates} = parent.evaluation;
  assert(baselineGate.includes('versus unchanged map probability'));
  const {initialRating,k,scale,minCompletedProMapsPerPlayer} = V1_FEATURE_POLICY;
  assert.deepEqual({initialRating,k,scale},parent.candidate.elo);
  assert.equal(minCompletedProMapsPerPlayer,parent.candidate.minimumEarlierCompletedProMapsPerPlayer);
  const paths = ['tools/research/direct-elo-bo3-spec.mjs','tools/research/series-release-scope.mjs',
    'tools/research/series-development-core.mjs','packages/prediction/src/v1-features.ts',
    'packages/prediction/src/v1-candidate.ts','packages/prediction/src/series/candidate.ts',
    'packages/analytics/src/forecast-metrics.ts'];
  const sources = await Promise.all(paths.map(async path=>({path,sha256:digest(await readFile(new URL(path,root)))})));
  return {
    format:'direct-elo-bo3-spec-v1',candidateId:'direct-player-mean-elo-bo3-v1',
    status:'specified_not_registered',target:parent.target,bestOf:3,
    parentPolicy:{path:parentPolicy,sha256:parentSha256},sources,
    candidate:{initialRating,k,scale,minCompletedProMapsPerPlayer,featureProfile:V1_FEATURE_POLICY.version,
      difference:'mean_of_five_team_A_ratings_minus_mean_of_five_team_B_ratings',
      seriesProbability:'1 / (1 + 10 ** (-difference / 400))',fittedParameters:0},
    scope:{...SERIES_RELEASE_SCOPE,tier:1,dataset:parent.dataset,
      excludedDevelopmentEditionIds:['17765','17891','18058','18358','19696','19719','19785'],
      history:'exclude every map in the registered target editions and all protected holdouts from rating updates for both formulas',
      decision:'one predeclared primary candidate; comparators scored on exactly the same series'},
    evaluation:{...commonGates,pairedDifferences:'directElo loss minus comparator loss',
      pairedUpper95:{constant:{probability:0.5,metrics:['brier','logLoss'],operator:'<',threshold:0},
        iidBO3:{probability:'p*p*(3-2*p), p=directElo',metrics:['brier','logLoss'],operator:'<=',threshold:0.01}},
      probabilityBias:'absolute value of mean(team A probability minus team A outcome)',
      reliability:'team A orientation; bins left-closed, last upper bound inclusive; ECE weighted by observed series count',
      stabilitySplit:'earliest floor(n/2) scored series, followed by the remainder',
      bootstrapDraw:'sample n scored whole series with replacement per draw; identical sampled indices for all comparators; recompute ECE per draw',
      decision:'all gates required at one terminal assessment; no fallback selection using this cohort'},
    registration:{requiredBeforeOutcomes:parent.registration.requirement,
      additionallyPin:['this specification digest','complete executable and evaluator manifest',
        'historical scope and eligibility evidence from both PCs','complete edition denominator and chronological window'],
      registeredAt:null,editionIds:null},
    syntheticProbes:[-400,0,400].map(difference=>({difference,
      ...scoreDirectEloBO3(3,{status:'ready',features:{eloDifference:difference}})})),
    independentOutcomesOpened:0,deployable:false,collectionAllowed:false,activationAllowed:false
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const args=process.argv.slice(2);
  assert(args.length===0 || (args.length===1 && args[0]==='--verify'),'use no arguments or --verify');
  const output=JSON.stringify(await specification(),null,2)+'\n';
  if (args.length) {
    assert.equal(await readFile(new URL(evidence,root),'utf8'),output,'frozen specification differs');
    console.log(digest(output));
  } else process.stdout.write(output);
}
