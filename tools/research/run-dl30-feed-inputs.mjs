import {runFeedInputs} from './dl30-feed-inputs.mjs';
const result=await runFeedInputs(process.env.RESEARCH_DATABASE_URL);
console.log(JSON.stringify(result));
if(result.failed?.length||result.researchScores?.failed.length)process.exitCode=1;
