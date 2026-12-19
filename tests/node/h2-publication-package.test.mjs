import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {organizerScheduleFixture} from '../fixtures/h2-organizer-schedules.mjs';
import {baselineFiles,bundleMonitor} from '../../tools/research/h2-vps/pack.mjs';

const project=fileURLToPath(new URL('../../',import.meta.url));
const entry='tools/research/h2-vps/monitor.mjs';

async function temporary(t){
  const parent=resolve(tmpdir());
  const root=await mkdtemp(join(parent,'h2 portable test '));
  t.after(async()=>{
    assert.equal(dirname(root),parent);
    await rm(root,{force:true,recursive:true});
  });
  return root;
}

test('standalone Node entry replays a synthetic archive without checkout access, nested CLIs or installed packages',async t=>{
  const root=await temporary(t);
  await mkdir(join(root,dirname(entry)),{recursive:true});
  await writeFile(join(root,entry),await bundleMonitor());
  const selection='docs/evidence/h2-january-joint-window-owner-selection-20261211.json';
  await mkdir(join(root,dirname(selection)),{recursive:true});
  for(const name of [selection,'tools/research/player-hero-conditional-future-policy.json']){
    await copyFile(join(project,name),join(root,name));
  }
  const {watch}=organizerScheduleFixture();
  for(const row of watch.reviews) for(const stage of row.stages){
    stage.beginAt=row.slots.find(m=>m.stageId===stage.id).scheduledAt;
  }
  const save=async(name,value)=>{
    const bytes=JSON.stringify(value),hash=sha(bytes);
    await writeFile(join(root,name+'-'+hash+'.json'),bytes);
    return hash;
  };
  const at=watch.checkedAt;
  const summarySha256=await save('summary',{format:'h2-joint-readiness-summary-v2',
    watchSha256:await save('watch',watch),watchCheckedAt:at,checkedAt:at});
  const cycle=await save('organizers',{format:'h2-organizer-cycle-v1',summarySha256,checkedAt:at,
    pages:watch.reviews.map(({key})=>({key,status:'section_unchanged'}))});
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[
    '--permission','--allow-fs-read='+root,'--no-global-search-paths',entry,...args
  ],{cwd:root,env:{SystemRoot:process.env.SystemRoot},windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:30000}));
  const [first,again]=run('replay','.',cycle,cycle);
  assert.deepEqual(first.editions.map(e=>e.pairedMeetingIds.length),[13,12]);
  assert.equal(first.status,'changed');
  assert.equal(again.status,'unchanged');
  assert.equal(first.registrationPerformed,false);
  assert.deepEqual(run('status','.'),{status:'not_started'});
  await writeFile(join(root,selection),'{}');
  assert.throws(()=>run('replay','.',cycle),error=>error.status!==0 && error.stderr.includes('selection_changed'));
});

test('missing or altered private baseline cannot be silently replaced by arbitrary local files',async t=>{
  const root=await temporary(t);
  const proof=JSON.parse(await readFile(join(project,'docs/evidence/h2-january-readiness-20261220.json')));
  await writeFile(join(root,'.env'),'synthetic-only');
  await assert.rejects(baselineFiles(root,root),{code:'ENOENT'});
  await writeFile(join(root,'organizers-'+proof.references.cycleSha256+'.json'),'{}');
  await assert.rejects(baselineFiles(root,root),/pinned_input_changed/);
});
