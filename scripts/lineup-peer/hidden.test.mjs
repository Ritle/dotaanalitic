import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,copyFile,writeFile,readFile,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

test('Windows GUI launcher preserves spaced paths, captures logs and returns failure without a visible console',
 {skip:process.platform!=='win32'},async()=>{
  await mkdir('.tools',{recursive:true});
  const dir=await mkdtemp(resolve('.tools/peer hidden '));
  for(const name of ['hidden.vbs','hidden.mjs'])await copyFile(new URL(name,import.meta.url),join(dir,name));
  await writeFile(join(dir,'fixture.env'),'PEER_LAUNCH_FIXTURE=synthetic\n');
  await writeFile(join(dir,'settings.json'),'{}');
  // This fixture replaces run.mjs only in an isolated directory. No DB or network.
  await writeFile(join(dir,'run.mjs'),String.raw`import {writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const visibility=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
 'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public class ConsoleVisibility { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd); }\'; [ConsoleVisibility]::IsWindowVisible([ConsoleVisibility]::GetConsoleWindow())'],{windowsHide:true,encoding:'utf8'});
writeFileSync('observed.json',JSON.stringify({args:process.argv.slice(2),marker:process.env.PEER_LAUNCH_FIXTURE,cwd:process.cwd(),visible:visibility.stdout.trim(),probeExit:visibility.status}));
console.log('synthetic stdout');console.error('synthetic stderr');process.exitCode=7;
`);
  const host=join(process.env.SystemRoot,'System32','wscript.exe');
  const result=spawnSync(host,['//B','//Nologo',join(dir,'hidden.vbs'),process.execPath,dir,
    join(dir,'fixture.env'),join(dir,'settings.json')],{windowsHide:true,timeout:30000});
  assert.equal(result.status,7);
  const observed=JSON.parse(await readFile(join(dir,'observed.json'),'utf8'));
  assert.deepEqual(observed.args,['sync',join(dir,'settings.json')]);
  assert.equal(observed.marker,'synthetic');assert.equal(observed.cwd,dir);
  assert.equal(observed.probeExit,0);assert.equal(observed.visible,'False');
  assert.equal((await readFile(join(dir,'peer-last.stdout.log'),'utf8')).trim(),'synthetic stdout');
  assert.equal((await readFile(join(dir,'peer-last.stderr.log'),'utf8')).trim(),'synthetic stderr');
  assert.equal(JSON.parse(await readFile(join(dir,'peer-last-status.json'),'utf8')).exitCode,7);
 });

test('scheduler selects the GUI launcher without registering a real task',{skip:process.platform!=='win32'},async()=>{
  const dir=await mkdtemp(resolve('.tools/peer schedule '));
  await writeFile(join(dir,'settings.json'),JSON.stringify({origin:'pc1',peer:'pc2'}));
  await writeFile(join(dir,'fixture.env'),'');
  await writeFile(join(dir,'check.ps1'),String.raw`param($Schedule,$Settings,$DotEnv,$OutputFile)
$ErrorActionPreference='Stop'
function Get-ScheduledTask { [CmdletBinding()]param($TaskName) }
function New-ScheduledTaskAction { param($Execute,$WorkingDirectory,$Argument)
  @{Execute=$Execute;WorkingDirectory=$WorkingDirectory;Argument=$Argument}|ConvertTo-Json|Set-Content -LiteralPath $OutputFile -Encoding UTF8
}
function New-ScheduledTaskTrigger { return @{} }
function New-ScheduledTaskPrincipal { return @{} }
function New-ScheduledTaskSettingsSet { return @{} }
function Register-ScheduledTask { return @{TaskName='synthetic';State='not registered'} }
. $Schedule -Settings $Settings -DotEnv $DotEnv
`);
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',
    join(dir,'check.ps1'),fileURLToPath(new URL('schedule.ps1',import.meta.url)),join(dir,'settings.json'),
    join(dir,'fixture.env'),join(dir,'action.json')],{windowsHide:true,encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,result.stderr);
  const action=JSON.parse((await readFile(join(dir,'action.json'),'utf8')).replace(/^\uFEFF/,''));
  assert.match(action.Execute,/\\wscript\.exe$/i);
  assert.ok(action.Argument.startsWith('//B //Nologo '));
  assert.ok(action.Argument.includes('"'+join(dir,'settings.json')+'"'));
  assert.equal(action.WorkingDirectory,resolve('.'));
});
