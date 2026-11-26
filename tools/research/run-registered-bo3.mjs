import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rmdir,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {frozenSpec} from './direct-elo-bo3-assessment.mjs';
import {bindAssessment,encode,hashSchema,makeFixture,manifestSha256,preparePlan,sha} from './registered-bo3-fixture.mjs';
import {register,terminal} from './registered-bo3-journal.mjs';

const [mode,arg,path,...extra]=process.argv.slice(2);
assert(arg && !extra.length && ['fixture','register','assess','result'].includes(mode)
  && (mode==='assess'?Boolean(path):path===undefined),'usage: fixture NEW_DIRECTORY | register DIRECTORY | assess PLAN_SHA OUTCOMES.json | result PLAN_SHA');
const evaluator=fileURLToPath(new URL('./check-direct-elo-bo3.mjs',import.meta.url));
async function adapterDigest() {
  const files=['run-registered-bo3.mjs','registered-bo3-fixture.mjs','registered-bo3-journal.mjs'];
  return sha(encode(await Promise.all(files.map(async file=>[file,sha(await readFile(new URL(file,import.meta.url)))]))));
}
async function calculate(plan,inventory,features,outcomes) {
  assert.equal(plan.adapterSha256,await adapterDigest(),'registration adapter changed');
  const spec=await frozenSpec();
  const input=encode(bindAssessment(plan,inventory,features,outcomes,spec));
  const directory=await mkdtemp(join(tmpdir(),'bo3-assess-')),file=join(directory,'input.json');
  try {
    await writeFile(file,input,{flag:'wx'});
    const output=JSON.parse(execFileSync(process.execPath,[evaluator,file],{encoding:'utf8',windowsHide:true}));
    assert.equal(output.inputSha256,sha(input));
    assert.equal(output.manifestSha256,plan.manifestSha256);
    assert.equal(output.specSha256,plan.specSha256);
    assert(output.syntheticOnly && output.deployable===false && output.activationAllowed===false);
    return output;
  } finally {
    await unlink(file).catch(error=>{if(error.code!=='ENOENT') throw error;});
    await rmdir(directory);
  }
}

if(mode==='fixture') {
  const files=makeFixture();
  await mkdir(arg);
  for(const [name,bytes] of Object.entries(files)) await writeFile(join(arg,name+'.json'),bytes,{flag:'wx'});
  await writeFile(join(arg,'outcomes.sha256'),sha(files.outcomes)+'\n',{flag:'wx'});
  console.log(JSON.stringify({status:'synthetic_fixture_created',directory:arg}));
} else {
  const url=process.env.RESEARCH_DATABASE_URL;
  assert(url && ['postgres:','postgresql:'].includes(new URL(url).protocol),'RESEARCH_DATABASE_URL required');
  const db=new pg.Client({connectionString:url,connectionTimeoutMillis:10000});
  await db.connect();
  try {
    let result;
    if(mode==='register') {
      const [inventory,features,receipt]=await Promise.all(['inventory.json','features.json','outcomes.sha256'].map(name=>readFile(join(arg,name))));
      assert.equal(execFileSync(process.execPath,[evaluator,'--verify'],{encoding:'utf8',windowsHide:true}).trim(),manifestSha256);
      const plan=preparePlan(inventory,features,receipt.toString().trim(),await adapterDigest(),await frozenSpec());
      result=await register(db,plan,inventory,features);
    } else {
      hashSchema.parse(arg);
      result=await terminal(db,arg,mode==='assess'?()=>readFile(path):null,calculate);
    }
    process.stdout.write(encode(result));
  } finally {await db.end();}
}
