import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('Windows timing launcher waits, preserves the task arguments and returns the child exit code',
  {skip:process.platform!=='win32'}, async()=>{
    const root = await mkdtemp(join(tmpdir(),'dl30 launcher '));
    const launcher = fileURLToPath(new URL('../../tools/research/run-dl30-timing.vbs',import.meta.url));
    // Keep host initialization errors in the test output, including in restricted Windows sessions.
    const run = mode=>spawnSync('cscript.exe',['//B','//Nologo',launcher,process.execPath,mode],
      {cwd:root,windowsHide:true,timeout:15000});
    try {
      await mkdir(join(root,'tools','research'),{recursive:true});
      await writeFile(join(root,'.env'),'DL30_TEST_LAUNCHER=loaded');
      await writeFile(join(root,'tools','research','dl30-parallel-timing.mjs'),`
        import {writeFileSync} from 'node:fs';
        writeFileSync('receipt.json',JSON.stringify([process.env.DL30_TEST_LAUNCHER,...process.argv.slice(2)]));
        process.exitCode = 37;
      `);
      for (const mode of ['poll','report-final']) {
        const result = run(mode);
        assert.ifError(result.error);
        assert.equal(result.status,37,Buffer.concat([result.stdout,result.stderr]).toString().trim() || undefined);
        const args = JSON.parse(await readFile(join(root,'receipt.json'),'utf8'));
        const journal = '.tools/dl30-parallel-timing-round2';
        assert.deepEqual(args,mode==='poll'?['loaded',mode,journal]:[null,mode,journal,journal+'-final.json']);
      }
      await writeFile(join(root,'tools','research','collect-dl30-first-pairs.mjs'),
        "process.exitCode = process.env.DL30_TEST_LAUNCHER === 'loaded' && process.argv.length === 2 ? 31 : 1;");
      assert.equal(run('prepare-pairs').status,31);
      assert.equal(run('invalid').status,2);
    } finally { await rm(root,{force:true,recursive:true}); }
  });
