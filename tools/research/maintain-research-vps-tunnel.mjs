import {spawn} from 'node:child_process';
import {createServer,createConnection} from 'node:net';
import {readFile,writeFile,mkdir,stat,appendFile,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {parseTunnelArgs,normalizePin,sshArgs,sshSpawnOptions,supervisorSpawnOptions,controlFailureState,failureKind,retryDelay,forwardReady} from './research-tunnel-core.mjs';

export const controlPath=port=>process.platform==='win32'?'\\\\.\\pipe\\dota-analytics-research-vps-'+port:
 join(tmpdir(),'dota-analytics-research-vps-'+process.getuid()+'-'+port+'.sock');
async function ensureFree(port){
 const server=createServer(socket=>socket.destroy());
 await new Promise((ok,fail)=>{
  server.once('error',()=>fail(Error('port_in_use')));
  server.listen({host:'127.0.0.1',port,exclusive:true},()=>server.close(ok));
 });
}
export async function control(port,command){
 return new Promise(resolve=>{
  const socket=createConnection(controlPath(port));let body='',done=false;
  const finish=value=>{if(done)return;done=true;socket.destroy();resolve(value);};
  socket.setTimeout(2000,()=>finish({state:'control_unavailable'}));
  socket.on('error',error=>finish({state:controlFailureState(error.code)}));
  socket.on('connect',()=>socket.write(command+'\n'));
  socket.on('data',chunk=>{
   body+=chunk;
   if(body.length>8192)return finish({state:'control_unavailable'});
   if(body.includes('\n'))try{finish(JSON.parse(body.trim()));}catch{finish({state:'control_unavailable'});}
  });
  socket.on('end',()=>{if(!done)finish({state:'control_unavailable'});});
 });
}
async function validateFiles(config){
 const identity=await stat(config.identity).catch(()=>null);
 if(!identity?.isFile())throw Error('identity_unavailable');
 const pinStat=await stat(config.knownHosts).catch(()=>null);
 if(!pinStat?.isFile()||pinStat.size>65536)throw Error('known_hosts_invalid');
 return normalizePin(await readFile(config.knownHosts,'utf8'),config.server);
}
async function run(config){
 const pin=await validateFiles(config);
 let state={state:'starting',server:config.server,port:config.port,supervisorPid:process.pid,
  sshPid:null,attempt:0,connectedAt:null,nextRetryAt:null,reason:null,updatedAt:new Date().toISOString()};
 let child=null,stopping=false,connectionAt=null;
 const abort=new AbortController();
 const stop=()=>{stopping=true;abort.abort();try{child?.kill();}catch{}};
 const server=createServer(socket=>{
  let request='';
  socket.setTimeout(2000,()=>socket.destroy());
  socket.on('error',()=>{});
  socket.on('data',chunk=>{
   request+=chunk;if(request.length>64)return socket.destroy();
   if(!request.includes('\n'))return;
   if(request==='stop\n'){stop();socket.end(JSON.stringify({...state,state:'stopping'})+'\n');}
   else if(request==='reconnect\n'){
    const owned=child;
    if(!stopping)try{owned?.kill();}catch{}
    socket.end(JSON.stringify({...state,state:owned&&!stopping?'reconnecting':state.state})+'\n');
   }
   else if(request==='status\n')socket.end(JSON.stringify(state)+'\n');
   else socket.destroy();
  });
 });
 try{
  await new Promise((ok,fail)=>{
   server.once('error',fail);server.listen(controlPath(config.port),ok);
  });
 }catch(error){
  if(error.code==='EADDRINUSE'){console.log(JSON.stringify({state:'already_running',port:config.port}));return;}
  throw Error('control_unavailable');
 }
 const statusPath=join(config.stateDir,'status.json'),logPath=join(config.stateDir,'events.jsonl');
 let writes=Promise.resolve();
 const publish=update=>{
  state={...state,...update,updatedAt:new Date().toISOString()};
  const text=JSON.stringify(state);
  writes=writes.then(async()=>{
   await writeFile(statusPath+'.tmp',text+'\n',{mode:0o600});
   await rename(statusPath+'.tmp',statusPath);
   if((await stat(logPath).catch(()=>null))?.size>1048576)await rename(logPath,logPath+'.1');
   await appendFile(logPath,text+'\n',{mode:0o600});
  });
  return writes;
 };
 const pinnedPath=join(config.stateDir,'pinned-known-hosts');
 const validatePin=async()=>{
  if(normalizePin(await readFile(config.knownHosts,'utf8'),config.server)!==pin ||
     normalizePin(await readFile(pinnedPath,'utf8'),config.server)!==pin)throw Error('known_hosts_changed');
 };
 process.on('SIGINT',stop);process.on('SIGTERM',stop);
 let failed=false;
 try{
  await mkdir(config.stateDir,{recursive:true,mode:0o700});
  // Freeze only the public host pin. The private identity is never copied.
  await writeFile(pinnedPath,pin+'\n',{mode:0o600});
  await publish({});
  let failures=0;
  while(!stopping){
   try{await validatePin();await ensureFree(config.port);}catch(error){
    failed=true;await publish({state:'fatal',reason:['port_in_use','known_hosts_changed'].includes(error.message)?error.message:'known_hosts_invalid',sshPid:null,nextRetryAt:null});break;
   }
   if(stopping)break;
   await publish({state:'starting',attempt:state.attempt+1,reason:null,sshPid:null,nextRetryAt:null,connectedAt:null});
   if(stopping)break;
   connectionAt=null;
   let stderr='',spawnFailed=false,startupTimedOut=false;
   child=spawn(process.platform==='win32'?'ssh.exe':'ssh',sshArgs({...config,knownHosts:pinnedPath}),sshSpawnOptions());
   const owned=child;
   // Register exit/error handlers before any asynchronous state write.
   const exited=new Promise(resolve=>{
    owned.once('error',()=>{spawnFailed=true;resolve();});
    owned.once('close',resolve);
   });
   const startup=setTimeout(()=>{if(connectionAt===null){startupTimedOut=true;try{owned.kill();}catch{}}},30000);
   owned.stderr?.on('data',chunk=>{
    stderr=(stderr+chunk.toString('utf8')).slice(-8192);
    if(!stopping&&connectionAt===null&&forwardReady(stderr,config.port)){
     connectionAt=Date.now();clearTimeout(startup);
     void publish({state:'connected',connectedAt:new Date(connectionAt).toISOString(),reason:null})
      .catch(()=>stop());
    }
   });
   await publish({sshPid:owned.pid??null});
   await exited;
   clearTimeout(startup);child=null;
   await writes;
   if(stopping)break;
   const classified=failureKind(stderr);
   const reason=spawnFailed?'ssh_unavailable':classified!=='connection_lost'?classified:startupTimedOut?'startup_timeout':'connection_lost';
   if(!['connection_lost','startup_timeout'].includes(reason)){
    failed=true;await publish({state:'fatal',reason,sshPid:null,nextRetryAt:null});break;
   }
   if(connectionAt!==null&&Date.now()-connectionAt>=60000)failures=0;
   failures++;
   const wait=retryDelay(failures);
   await publish({state:'backoff',reason,sshPid:null,nextRetryAt:new Date(Date.now()+wait).toISOString()});
   await delay(wait,undefined,{signal:abort.signal}).catch(()=>{});
  }
  if(!failed)await publish({state:'stopped',reason:null,sshPid:null,nextRetryAt:null});
 }finally{
  stop();await writes.catch(()=>{});
  process.off('SIGINT',stop);process.off('SIGTERM',stop);
  await new Promise(resolve=>server.close(resolve));
 }
 if(failed)process.exitCode=1;
}
async function start(config){
 await validateFiles(config);
 const existing=await control(config.port,'status');
 if(existing.state!=='not_running'){
  if(existing.server!==config.server)throw Error('control_unavailable');
  return {state:'already_running',supervisorPid:existing.supervisorPid,port:config.port};
 }
 return new Promise((ok,fail)=>{
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'run',
   '--server',config.server,'--identity',config.identity,'--known-hosts',config.knownHosts,
   '--port',String(config.port),'--state-dir',config.stateDir],supervisorSpawnOptions());
  child.once('error',()=>fail(Error('tunnel_unavailable')));
  child.once('spawn',()=>{child.unref();ok({state:'start_requested',supervisorPid:child.pid,port:config.port});});
 });
}
const allowedErrors=new Set(['tunnel_arguments','tunnel_port','known_hosts_invalid','identity_unavailable','port_in_use','control_unavailable']);
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
 try{
  const config=parseTunnelArgs(process.argv.slice(2));
  if(config.command==='run')await run(config);
  else if(config.command==='start')console.log(JSON.stringify(await start(config)));
  else console.log(JSON.stringify(await control(config.port,config.command)));
 }catch(error){
  console.error(JSON.stringify({state:'fatal',reason:allowedErrors.has(error.message)?error.message:'tunnel_unavailable'}));
  process.exitCode=1;
 }
}
