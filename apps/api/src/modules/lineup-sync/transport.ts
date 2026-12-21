import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomInt} from 'node:crypto';
import {createDatabase,type Db} from '@dota/db';

export function registryUrl(value:string){
  const url=new URL(value);
  if(!['postgres:','postgresql:'].includes(url.protocol)||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||
    url.pathname!=='/dota_registry'||url.search||url.hash)throw new Error('registry_target');
  return url;
}

// Only the pinned tunnel started by this attempt is used and closed. No DB secret in ssh arguments.
async function openTunnel(dir:string,url:URL){
  const hostLine=(await readFile(resolve(dir,'research-vps-known-hosts'),'utf8')).trim();
  const host=/^([A-Za-z0-9][A-Za-z0-9.-]*) ssh-ed25519 [A-Za-z0-9+/]+=*$/.exec(hostLine)?.[1];
  if(!host)throw new Error('registry_host');
  url.hostname='127.0.0.1';
  url.port=String(randomInt(41000,60000));
  const child=spawn('ssh',['-v','-F','none','-N','-T','-i','research-vps-client-ed25519',
    '-o','IdentitiesOnly=yes','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','HostKeyAlgorithms=ssh-ed25519',
    '-o','UserKnownHostsFile=research-vps-known-hosts','-o','GlobalKnownHostsFile=none','-o','ExitOnForwardFailure=yes',
    '-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2',
    '-L','127.0.0.1:'+url.port+':127.0.0.1:5432','dota-registry-tunnel@'+host],
    {cwd:dir,windowsHide:true,stdio:['ignore','ignore','pipe']});
  const stop=()=>{if(child.exitCode===null&&!child.killed)child.kill();};
  try{
    await new Promise<void>((ready,fail)=>{
      const reject=()=>fail(new Error('registry_tunnel'));
      const timer=setTimeout(reject,18000);
      child.once('error',()=>{clearTimeout(timer);reject();});
      child.once('exit',()=>{clearTimeout(timer);reject();});
      let log='';
      child.stderr.on('data',(data:Buffer)=>{
        log=(log+data.toString()).slice(-8192);
        if(log.includes('Entering interactive session.')){clearTimeout(timer);ready();}
      });
    });
    return stop;
  }catch(error){stop();throw error;}
}

async function withTarget<T>(address:string,dir:string|undefined,database:'dota_registry'|'dota_operations_stage',use:(db:Db)=>Promise<T>){
  const target=registryUrl(address);
  target.pathname='/'+database;
  const close=dir?await openTunnel(resolve(dir),target):undefined;
  try{
    target.searchParams.set('statement_timeout','30000');
    target.searchParams.set('query_timeout','45000');
    const remote=createDatabase(target.href);
    try{return await use(remote);}finally{await remote.destroy();}
  }finally{close?.();}
}

export const withRegistry=<T>(address:string,dir:string|undefined,use:(db:Db)=>Promise<T>)=>
  withTarget(address,dir,'dota_registry',use);
export const withOperations=<T>(address:string,dir:string|undefined,use:(db:Db)=>Promise<T>)=>
  withTarget(address,dir,'dota_operations_stage',use);
