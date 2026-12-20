import {resolve} from 'node:path';
export const TUNNEL_OPTIONS=new Set(['server','identity','known-hosts','port','state-dir']);
export function parseTunnelArgs(argv){
 const [command,...args]=argv;
 if(!['run','start','status','stop','reconnect'].includes(command)||args.length%2)throw Error('tunnel_arguments');
 const values={};
 for(let i=0;i<args.length;i+=2){
  const name=args[i]?.slice(2),value=args[i+1];
  if(!args[i]?.startsWith('--')||!TUNNEL_OPTIONS.has(name)||Object.hasOwn(values,name)||!value||/["\0\r\n]/.test(value)||value.includes('${'))
   throw Error('tunnel_arguments');
  values[name]=value;
 }
 if(!/^[1-9]\d{3,4}$/.test(values.port??'55433'))throw Error('tunnel_port');
 const port=Number(values.port??55433);
 if(port<1024||port>65535)throw Error('tunnel_port');
 if(!['run','start'].includes(command)){
  if(Object.keys(values).some(key=>key!=='port'))throw Error('tunnel_arguments');
  return {command,port};
 }
 if(!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(values.server??'')||!values.identity||!values['known-hosts'])
  throw Error('tunnel_arguments');
 return {command,port,server:values.server,identity:resolve(values.identity),knownHosts:resolve(values['known-hosts']),
  stateDir:resolve(values['state-dir']??'.tools/research-tunnel-'+port)};
}
export function normalizePin(text,server){
 const pin=text.trim();
 if(!new RegExp('^'+server.replaceAll('.','\\.')+' ssh-ed25519 [A-Za-z0-9+/]+={0,2}$').test(pin))
  throw Error('known_hosts_invalid');
 return pin;
}
export function sshArgs(config){
 const hostFile=config.knownHosts.replaceAll('\\','/').replaceAll('%','%%');
 if(/["\0\r\n]/.test(hostFile)||hostFile.includes('${'))throw Error('tunnel_arguments');
 return ['-F','none','-N','-T','-v','-i',config.identity,
  '-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','PasswordAuthentication=no','-o','KbdInteractiveAuthentication=no',
  '-o','StrictHostKeyChecking=yes','-o','HostKeyAlgorithms=ssh-ed25519','-o','UserKnownHostsFile="'+hostFile+'"',
  '-o','GlobalKnownHostsFile=none','-o','UpdateHostKeys=no','-o','ExitOnForwardFailure=yes',
  '-o','ConnectTimeout=10','-o','ServerAliveInterval=30','-o','ServerAliveCountMax=3',
  '-L','127.0.0.1:'+config.port+':127.0.0.1:5432','dota-registry-tunnel@'+config.server];
}
export const sshSpawnOptions=()=>({windowsHide:true,stdio:['ignore','ignore','pipe'],shell:false});
export const supervisorSpawnOptions=()=>({detached:true,windowsHide:true,stdio:'ignore',shell:false});
export const controlFailureState=code=>['ENOENT','ECONNREFUSED'].includes(code)?'not_running':'control_unavailable';
export function failureKind(stderr){
 if(/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No ED25519 host key is known/i.test(stderr))return 'host_verification_failed';
 if(/Permission denied|Authentication failed|no supported authentication methods/i.test(stderr))return 'authentication_failed';
 if(/no such identity|identity file .*not accessible|Load key .*invalid format|UNPROTECTED PRIVATE KEY FILE|bad permissions/i.test(stderr))return 'identity_unavailable';
 if(/Address already in use|cannot listen to port|Could not request local forwarding/i.test(stderr))return 'port_in_use';
 if(/Bad configuration option|command-line line .*Bad|unknown option/i.test(stderr))return 'ssh_configuration_invalid';
 return 'connection_lost';
}
export const retryDelay=failures=>Math.min(30000,1000*2**Math.min(5,Math.max(0,failures-1)));
export const forwardReady=(stderr,port)=>stderr.includes('Local forwarding listening on 127.0.0.1 port '+port+'.');
