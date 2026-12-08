import {pathToFileURL} from 'node:url';
import {reviewPlayoffs} from './playoff-stage-disclosure.mjs';

const inputs={
  archive:['fall21-archive.json','53cd51c1a44cc273290d4e06c067f22c28a1eb416ad146e57d5cf5b3941f7a47'],
  stage:['fall21-stage.json','718817558896cfff2df67885a629997389480e603b9a33f6e755d6f6dfd08dcd'],
  ledger:['fall21-ledger.json','6edc7c7dd1c5037e6fb83b6670938bf4fe00033f18623c26cc97a737d841498a'],
  panel:['s3-09-pc2-historical-union-2020-2024-r1.json','c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593'],
  arlington:['s3-09-pc2-arlington22-disclosure-r1.json','a2ac8f64c08481b678fffed64e9c3288899f1642c2dbbe8d54dc2ef4d98a9d47'],
  dubai:['s3-09-pc2-dubai22-disclosure-r1.json','2378970ebe19bd89d3e422079dc471cdff561ab8a39a2dd68056fc1db763540d'],
  riyadh:['s3-09-pc2-riyadh22-disclosure-r1.json','ae291a523e027e5d5afe9b9721a586aaf61f657e2a12908051148a68da6b8637'],
  summer:['s3-09-pc2-summer21-disclosure-r1.json','49304270fa080ae76e0734ac9a5ba04d1e047c3e9b44a1cd18ebe5954e358558'],
  oga:['s3-09-pc2-oga-pit21-disclosure-r1.json','89987e720f48d83ee4b90dceaac0e7c8f30e7cbc6c46ed6a2186b0420f41893a'],
};

const policy={inputs,leagueId:'13404',editionId:'3851',stageId:6529,format:'bo3-esl-fall-2021-disclosure-v1',
  priorReviews:['arlington','dubai','riyadh','summer','oga'],wholeLeague:false};
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await reviewPlayoffs(policy,process.argv.slice(2));
