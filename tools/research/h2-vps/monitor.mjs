import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,PandaScoreQuotaRepository} from '../../../packages/db/dist/index.js';
import {DurablePandaScoreBudget} from '../../../packages/ingestion/dist/index.js';
import {requestSource} from '../clock-source-http.mjs';
import {collectDl31Catalogue} from '../check-dl31-catalogs.mjs';
import {pollPublications,publicationStatus,replayPublications} from '../h2-publication-monitor.mjs';

export async function runMonitor({repository,db,directory,organizers,token}) {
  return repository.withH2ScheduleSlot(async()=>{
    const budget=new DurablePandaScoreBudget(repository);
    const read=(url,deadline)=>requestSource(url,(target,options)=>{
      const left=deadline-Date.now();
      assert(left>0,'watch_deadline_reached');
      return fetch(target,{...options,signal:AbortSignal.any([options.signal,AbortSignal.timeout(Math.min(left,25000))])});
    },{Authorization:'Bearer '+token},budget);
    const refreshCatalogue=options=>collectDl31Catalogue({...options,quotaDb:db,pandaToken:token});
    return pollPublications({directory,organizers,read,refreshCatalogue});
  });
}

async function main([command,directory,...hashes]) {
  if(command==='replay' && directory && hashes.length) return replayPublications(directory,hashes);
  if(command==='status' && directory && !hashes.length) return publicationStatus(directory);
  assert(command==='poll' && !directory && process.env.STATE_DIRECTORY && process.env.CREDENTIALS_DIRECTORY);
  const token=(await readFile(join(process.env.CREDENTIALS_DIRECTORY,'pandascore.token'),'utf8')).trim();
  assert(/^[!-~]{1,4096}$/.test(token));
  const db=createDatabase('postgresql://dota-schedule@localhost/dota_operations_stage?host=%2Fvar%2Frun%2Fpostgresql');
  try {
    const repository=new PandaScoreQuotaRepository(db,'');
    return await runMonitor({repository,db,token,directory:process.env.STATE_DIRECTORY,
      organizers:'/etc/dota-h2/organizers'});
  } finally {await db.destroy();}
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const result=await main(process.argv.slice(2));
    if(process.argv[2]==='poll') {
      for(const row of result.editions ?? []) {
        if(row.changes.length) console.log('<5>'+JSON.stringify({event:'h2_publication_changed',key:row.key,
          checkedAt:result.checkedAt,sha256:result.sha256,changes:row.changes}));
      }
    }
    console.log(JSON.stringify(result));
    if(result.status==='incomplete' || result.lastStatus==='incomplete') process.exitCode=1;
  } catch {
    console.error('h2_publication_check_failed');
    process.exitCode=1;
  }
}
