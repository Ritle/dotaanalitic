import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDatabase,PandaScoreQuotaRepository} from '../../../packages/db/dist/index.js';
import {PandaScoreClient} from '../../../packages/ingestion/dist/pandascore/client.js';
import {DurablePandaScoreBudget} from '../../../packages/ingestion/dist/pandascore/budget.js';
import {refreshRoster} from './rosters.mjs';

export async function feed(){
  const db=createDatabase('postgresql://dota-schedule@localhost/dota_operations_stage?host=/var/run/postgresql');
  try {
    const result=await refreshRoster(db,async stage=>{
      const token=(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'pandascore.token'),'utf8')).trim();
      const budget=new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db,''));
      const client=new PandaScoreClient({apiToken:token,maxRequests:2},{budget});
      const snapshot=await client.getTournamentRosters(stage);
      if(JSON.stringify(snapshot).includes(token))throw Error('credential_echo');
      return snapshot;
    });
    console.log(JSON.stringify(result));
    if(result.status==='failed')process.exitCode=1;
  }catch{console.error('bo3_roster_feed_failed');process.exitCode=1;}
  finally{await db.destroy();}
}
