import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import pg from 'pg';
import {createDatabase,PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {PandaScoreClient} from '../../packages/ingestion/dist/pandascore/client.js';
import {DurablePandaScoreBudget} from '../../packages/ingestion/dist/pandascore/budget.js';
import {collectSeriesResults,tournamentId} from './dl30-feed-results.mjs';
import {loadValveIndex,publishValveIndex} from './dl30-valve-results.mjs';
import {OpenDotaClient} from '../../packages/ingestion/dist/opendota/client.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/quota.js';
import {readOpenDotaClock} from './dl30-opendota-clock.mjs';

async function collect(probeMapId){
  const url='postgresql://dota-schedule@localhost/dota_operations_stage?host=%2Fvar%2Frun%2Fpostgresql';
  const db=new pg.Client({connectionString:url}),quota=createDatabase(url);
  try{
    await db.connect();
    const fetchPage=async()=>{
      const token=(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'pandascore.token'),'utf8')).trim();
      const budget=new DurablePandaScoreBudget(new PandaScoreQuotaRepository(quota,''));
      return new PandaScoreClient({apiToken:token,maxRequests:2},{budget}).getTournamentResultPage(tournamentId);
    };
    const openDota=new OpenDotaClient({attempts:1,maxRequests:12,timeoutMs:3500,maxWaitMs:2000},
      {budget:new PostgresProviderBudget(quota)});
    const readClock=(node,map)=>readOpenDotaClock(openDota,node,map);
    if(probeMapId){
      const index=await loadValveIndex();
      const nodes=index?.nodes.filter(n=>n.complete && n.matches[0]?.id===probeMapId)??[];
      assert.equal(nodes.length,1,'expected one first map in the fresh index');
      const receipt=await readClock(nodes[0]);
      return {mapId:probeMapId,receipt,agreesWithGraph:Boolean(receipt.start && receipt.start===nodes[0].start)};
    }
    return await collectSeriesResults(db,fetchPage,loadValveIndex,readClock);
  }finally{await db.end();await quota.destroy();}
}

try{
  const args=process.argv.slice(2);
  assert(args.length===0 || args.length===1 && args[0]==='--project-valve' ||
    args.length===2 && args[0]==='--check-opendota' && /^[1-9]\d{0,18}$/.test(args[1]));
  const result=args[0]==='--project-valve'?await publishValveIndex():await collect(args[1]);
  console.log(JSON.stringify(result));
}catch(error){
  console.error('dl30_series_results_failed',error.code??error.name);
  process.exitCode=1;
}
