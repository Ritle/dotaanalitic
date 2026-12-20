import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {resolve,join,dirname,basename} from 'node:path';
import {parseTunnelArgs,normalizePin,sshArgs,sshSpawnOptions,supervisorSpawnOptions,controlFailureState,failureKind,retryDelay,forwardReady} from '../../tools/research/research-tunnel-core.mjs';
import {control,controlPath} from '../../tools/research/maintain-research-vps-tunnel.mjs';
const launcher=resolve('tools/research/maintain-research-vps-tunnel.mjs');
const syntheticPin='127.0.0.1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISYNTHETIC';
async function fixture(fn){
 const root=resolve('.tools');await mkdir(root,{recursive:true});
 const dir=await mkdtemp(join(root,'tunnel-tests-'));
 try{
  await writeFile(join(dir,'identity'),'SYNTHETIC NOT A PRIVATE KEY');
  await writeFile(join(dir,'known-hosts'),syntheticPin+'\n');
  return await fn(dir);
 }finally{
  const path=resolve(dir);assert.equal(dirname(path),root);assert(basename(path).startsWith('tunnel-tests-'));
  await rm(path,{recursive:true,force:true});
 }
}
async function run(args,envOverrides={}){
 return new Promise((ok,fail)=>{
  const child=spawn(process.execPath,[launcher,...args],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,...envOverrides}});
  let stdout='',stderr='';const timer=setTimeout(()=>{child.kill();fail(Error('test_child_timeout'));},15000);
  child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
  child.once('error',fail);child.once('close',code=>{clearTimeout(timer);ok({code,stdout,stderr});});
 });
}
const startArgs=(dir,port)=>['run','--server','127.0.0.1','--identity',join(dir,'identity'),
 '--known-hosts',join(dir,'known-hosts'),'--port',String(port),'--state-dir',join(dir,'state with spaces')];
async function tcp(){
 const server=createServer(socket=>socket.destroy());
 await new Promise(resolve=>server.listen({host:'127.0.0.1',port:0},resolve));
 return server;
}
const close=server=>new Promise(resolve=>server.close(resolve));
test('only approved arguments, decimal ports and pinned-host inputs can reach SSH',()=>{
 const valid=parseTunnelArgs(['run','--server','188.120.244.4','--identity','key with spaces','--known-hosts','known','--port','55436']);
 assert.equal(valid.port,55436);assert(valid.identity.endsWith('key with spaces'));
 for(const args of [
  ['run','--server','bad; command','--identity','key','--known-hosts','known'],
  ['run','--server','host','--identity','key','--known-hosts','known','--port','65536'],
  ['status','--port','02222'],['stop','--port','22'],['status','--port','55433','--port','55433'],
  ['run','--server','host','--identity','key','--known-hosts','known','--ssh-option','unsafe'],
 ])assert.throws(()=>parseTunnelArgs(args));
});
test('public host pin rejects changed host, wildcard trust and multiple entries',()=>{
 assert.equal(normalizePin(syntheticPin+'\r\n','127.0.0.1'),syntheticPin);
 for(const text of [syntheticPin.replace('127.0.0.1','*'),syntheticPin+'\n'+syntheticPin,
  syntheticPin.replace('ssh-ed25519','ssh-rsa'),syntheticPin.replace('127.0.0.1','127x0x0x1')])
  assert.throws(()=>normalizePin(text,'127.0.0.1'));
});
test('SSH remains hidden, noninteractive, fixed-forward and strictly pinned with no shell',()=>{
 const args=sshArgs({server:'127.0.0.1',port:55436,identity:'key with spaces',knownHosts:'pin with spaces'});
 for(const value of ['StrictHostKeyChecking=yes','GlobalKnownHostsFile=none','IdentitiesOnly=yes',
  'PasswordAuthentication=no','KbdInteractiveAuthentication=no','BatchMode=yes','UpdateHostKeys=no',
  'ExitOnForwardFailure=yes','ServerAliveInterval=30','ServerAliveCountMax=3'])assert(args.includes(value));
 assert(args.includes('UserKnownHostsFile="pin with spaces"'));assert(args.includes('key with spaces'));
 assert.equal(args.at(-1),'dota-registry-tunnel@127.0.0.1');
 assert(args.includes('127.0.0.1:55436:127.0.0.1:5432'));
 assert.deepEqual(sshSpawnOptions(),{windowsHide:true,stdio:['ignore','ignore','pipe'],shell:false});
 assert.deepEqual(supervisorSpawnOptions(),{detached:true,windowsHide:true,stdio:'ignore',shell:false});
});
test('retry delay grows to a bound without busy looping',()=>{
 assert.deepEqual([1,2,3,4,5,6,9,100].map(retryDelay),[1000,2000,4000,8000,16000,30000,30000,30000]);
});
test('network errors retry; trust, authentication, key and port failures stop',()=>{
 for(const error of ['Connection reset','Connection timed out','Connection refused',''])assert.equal(failureKind(error),'connection_lost');
 for(const [text,kind] of [
  ['REMOTE HOST IDENTIFICATION HAS CHANGED!','host_verification_failed'],
  ['Host key verification failed.','host_verification_failed'],
  ['No ED25519 host key is known for host','host_verification_failed'],
  ['Permission denied (publickey).','authentication_failed'],
  ['UNPROTECTED PRIVATE KEY FILE!','identity_unavailable'],
  ['Load key file: invalid format','identity_unavailable'],
  ['bind [127.0.0.1]:55436: Address already in use','port_in_use'],
  ['Bad configuration option','ssh_configuration_invalid'],
 ])assert.equal(failureKind(text),kind);
});
test('only the requested forward is treated as connected',()=>{
 assert(forwardReady('debug1: Local forwarding listening on 127.0.0.1 port 55436.',55436));
 assert(!forwardReady('Authenticated to host',55436));
 assert(!forwardReady('Local forwarding listening on 127.0.0.1 port 55433.',55436));
});
test('permission failures are not reported as an absent controller',()=>{
 assert.equal(controlFailureState('ENOENT'),'not_running');
 assert.equal(controlFailureState('ECONNREFUSED'),'not_running');
 for(const code of ['EACCES','EPERM','ECONNRESET',undefined])assert.equal(controlFailureState(code),'control_unavailable');
});
test('a missing SSH executable produces one fatal attempt without an unhandled spawn error',()=>fixture(async dir=>{
 const held=await tcp(),port=held.address().port;await close(held);
 const result=await run(startArgs(dir,port),{PATH:join(dir,'no-executables')});
 assert.equal(result.code,1);
 const state=JSON.parse(await readFile(join(dir,'state with spaces','status.json'),'utf8'));
 assert.equal(state.state,'fatal');assert.equal(state.reason,'ssh_unavailable');assert.equal(state.attempt,1);
 assert(!result.stderr.includes('Unhandled'));assert(!result.stderr.includes('SYNTHETIC'));
}));
test('CLI preflight rejects invalid pins before starting any SSH process',()=>fixture(async dir=>{
 await writeFile(join(dir,'known-hosts'),'* ssh-ed25519 AAAA');
 const result=await run(startArgs(dir,55439));
 assert.equal(result.code,1);assert.deepEqual(JSON.parse(result.stderr),{state:'fatal',reason:'known_hosts_invalid'});
 assert(!result.stderr.includes(dir));
}));
test('occupied ports are left untouched and result in a fatal state, without SSH',()=>fixture(async dir=>{
 const held=await tcp(),port=held.address().port;
 try{
  const result=await run(startArgs(dir,port));
  assert.equal(result.code,1);
  const state=JSON.parse(await readFile(join(dir,'state with spaces','status.json'),'utf8'));
  assert.equal(state.state,'fatal');assert.equal(state.reason,'port_in_use');
  assert.equal(state.sshPid,null);assert.equal(state.attempt,0);
  assert(held.listening);
 }finally{await close(held);}
}));
test('an existing controller prevents a duplicate supervisor or SSH instance',()=>fixture(async dir=>{
 const held=await tcp(),port=held.address().port;
 const controller=createServer(socket=>socket.destroy());
 await new Promise(resolve=>controller.listen(controlPath(port),resolve));
 try{
  const result=await run(startArgs(dir,port));assert.equal(result.code,0);
  assert.deepEqual(JSON.parse(result.stdout),{state:'already_running',port});assert(controller.listening);
 }finally{await close(controller);await close(held);}
}));
test('local control supports status/stop and does not expose a TCP control listener',async()=>{
 const held=await tcp(),port=held.address().port,seen=[];
 const server=createServer(socket=>socket.once('data',data=>{
  seen.push(data.toString());socket.end(JSON.stringify({state:data.toString()==='stop\n'?'stopping':data.toString()==='reconnect\n'?'reconnecting':'connected',synthetic:true})+'\n');
 }));
 await new Promise(resolve=>server.listen(controlPath(port),resolve));
 try{
  assert.deepEqual(await control(port,'status'),{state:'connected',synthetic:true});
  assert.deepEqual(await control(port,'reconnect'),{state:'reconnecting',synthetic:true});
  assert.deepEqual(await control(port,'stop'),{state:'stopping',synthetic:true});
  assert.deepEqual(seen,['status\n','reconnect\n','stop\n']);
 }finally{await close(server);await close(held);}
});
test('Windows launcher parses without errors and keeps hidden reconnect opt-in',async()=>{
 const text=await readFile('tools/research/start-research-vps-tunnel.ps1','utf8');
 assert(text.includes('[switch]$Reconnect'));assert(text.includes('[switch]$Hidden'));
 assert(text.includes("$supervisorCommand = if ($Hidden) { 'start' } else { 'run' }"));
 if(process.platform!=='win32')return;
 const script="$errors=$null; $tokens=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:TUNNEL_LAUNCHER_UNDER_TEST,[ref]$tokens,[ref]$errors); if($errors.Count){Write-Output 'parser_error';exit 1}";
 const result=await new Promise((ok,fail)=>{
  const child=spawn('powershell.exe',['-NoProfile','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
   {windowsHide:true,stdio:'ignore',env:{...process.env,TUNNEL_LAUNCHER_UNDER_TEST:resolve('tools/research/start-research-vps-tunnel.ps1')}});
  child.once('error',fail);child.once('close',ok);
 });
 assert.equal(result,0);
});
