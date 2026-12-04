import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import pg from 'pg';
import {createDatabase,PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {PandaScoreClient} from '../../packages/ingestion/dist/pandascore/client.js';
import {DurablePandaScoreBudget} from '../../packages/ingestion/dist/pandascore/budget.js';
import {collectSeriesResults,tournamentId} from './dl30-feed-results.mjs';
import {loadValveIndex,publishValveIndex} from './dl30-valve-results.mjs';

async function collect(){
  const url='postgresql://dota-schedule@localhost/dota_operations_stage?host=%2Fvar%2Frun%2Fpostgresql';
  const db=new pg.Client({connectionString:url}),quota=createDatabase(url);
  try{
    await db.connect();
    const fetchPage=async()=>{
      const token=(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'pandascore.token'),'utf8')).trim();
      const budget=new DurablePandaScoreBudget(new PandaScoreQuotaRepository(quota,''));
      return new PandaScoreClient({apiToken:token,maxRequests:2},{budget}).getTournamentResultPage(tournamentId);
    };
    return await collectSeriesResults(db,fetchPage,loadValveIndex);
  }finally{await db.end();await quota.destroy();}
}

try{
  const result=process.argv[2]==='--project-valve'?await publishValveIndex():await collect();
  console.log(JSON.stringify(result));
}catch(error){
  console.error('dl30_series_results_failed',error.code??error.name);
  process.exitCode=1;
}
