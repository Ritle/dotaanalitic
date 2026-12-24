import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile,readdir,realpath,rm,rmdir} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';

test('access comparison packs no account import and refuses unsafe targets before connecting',async()=>{
 const env={...process.env};
 delete env.DATABASE_URL;
 const node=args=>execFileSync(process.execPath,args,{env,windowsHide:true,stdio:'pipe',encoding:'utf8'});
 const pack=JSON.parse(node(['tools/preparation/vps/pack-stage-evidence-trial.mjs','--compare-access']));
 const dir=await realpath(pack.dir);
 assert.equal(dirname(dir),await realpath('.tools'));
 assert.match(basename(dir),/^stage-evidence-[a-zA-Z0-9_-]{6}$/);
 try{
  assert.equal(pack.count,0);
  assert.deepEqual((await readdir(dir)).sort(),['SHA256SUMS','compare.mjs','stage-accounts.sql']);
  const digest=async name=>createHash('sha256').update(await readFile(join(dir,name))).digest('hex');
  for(const name of ['compare.mjs','stage-accounts.sql'])assert(pack.sums.includes(await digest(name)+'  '+name));
  assert.match(await readFile(join(dir,'stage-accounts.sql'),'utf8'),/current_database\(\) !~ '\^prep_trial_/);
  const copy='prep_trial_0123456789abcdef';
  for(const args of [['dota_operations_stage','before','1'],[copy+'?host=localhost','after','1'],
   [copy,'apply','1'],[copy,'before'],[copy,'after','1','1'],[copy,'after','0'],
   [copy,'before','--include-changed'],[copy,'after','--include-changed','1','1'],
   ['dota_operations_stage','before','--include-changed','1']]){
   assert.throws(()=>node([join(dir,'compare.mjs'),...args]),e=>e.status===1&&e.stderr.includes('ERR_ASSERTION'));
  }
 }finally{
  for(const name of ['SHA256SUMS','compare.mjs','stage-accounts.sql'])await rm(join(dir,name));
  await rmdir(dir);
 }
});
