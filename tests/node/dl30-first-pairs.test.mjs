import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {saveFirstPairs} from '../../tools/research/collect-dl30-first-pairs.mjs';

const row = {meetingId:'11',pageId:'5',team1:'7',team2:'8'};
const report = {page:{id:'5'},meeting:{providerMatchId:'11',opponents:[{providerTeamId:'8'},{providerTeamId:'7'}],
  scheduledAt:'2026-12-05T11:00:00.000Z'},forecastIssued:false,status:'ready'};
test('one receipt per pair, retry after a transient failure, no partial or duplicate output',async()=>{
  const dir = await mkdtemp(join(tmpdir(),'dl30-first-pairs-'));
  try {
    let runs = 0;
    const prepare = async()=>{runs++;return report;};
    const run = fn=>saveFirstPairs([row],dir,fn);
    assert.deepEqual((await run(async()=>({...report,reserveStatus:'registry_read_failed'}))).failed,['11']);
    assert.deepEqual(await readdir(dir),[]);
    const first = await run(prepare);
    assert.equal(first.saved,1);
    const path = join(dir,(await readdir(dir))[0]);
    const before = await readFile(path,'utf8');
    assert.equal(JSON.parse(before).input.forecastIssued,false);
    assert.equal((await run(prepare)).existing,1);
    assert.equal(runs,1);
    assert.equal(await readFile(path,'utf8'),before);
    const changed = {...row,team2:'9'};
    assert.deepEqual((await saveFirstPairs([changed],dir,prepare)).failed,['11']);
    assert.equal((await readdir(dir)).length,1);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
