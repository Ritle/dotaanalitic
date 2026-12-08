import {pathToFileURL} from 'node:url';
import {reviewPlayoffs} from './playoff-stage-disclosure.mjs';
export {bindFixture} from './playoff-stage-disclosure.mjs';

const inputs={
  archive:['oga21-archive.json','308a4557cb850c60540fc6cc2c08883dc798dcdeb24a40273bfe729cf39f23de'],
  stage:['oga21-stage.json','04f20e5d919e38b264f4ec2d9b2ece519dd5d3066f458b425b89f3baef6d1287'],
  ledger:['oga21-ledger.json','d422f9d53296ca53197f54e36f0a6c55be5e94a5931dfeb7ff4144d67f4c2372'],
  panel:['s3-09-pc2-historical-union-2020-2024-r1.json','c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593'],
  arlington:['s3-09-pc2-arlington22-disclosure-r1.json','a2ac8f64c08481b678fffed64e9c3288899f1642c2dbbe8d54dc2ef4d98a9d47'],
  dubai:['s3-09-pc2-dubai22-disclosure-r1.json','2378970ebe19bd89d3e422079dc471cdff561ab8a39a2dd68056fc1db763540d'],
  riyadh:['s3-09-pc2-riyadh22-disclosure-r1.json','ae291a523e027e5d5afe9b9721a586aaf61f657e2a12908051148a68da6b8637'],
  summer:['s3-09-pc2-summer21-disclosure-r1.json','49304270fa080ae76e0734ac9a5ba04d1e047c3e9b44a1cd18ebe5954e358558'],
};

const policy={inputs,leagueId:'13503',editionId:'3906',stageId:6642,format:'bo3-oga-pit-2021-disclosure-v1',
  priorReviews:['arlington','dubai','riyadh','summer'],wholeLeague:true};
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await reviewPlayoffs(policy,process.argv.slice(2));
