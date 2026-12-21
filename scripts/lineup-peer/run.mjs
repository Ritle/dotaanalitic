import {createPrivateKey,createPublicKey,generateKeyPairSync,randomUUID} from 'node:crypto';
import {resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {readConfig} from '../../apps/api/dist/config.js';
import {withRegistry} from '../../apps/api/dist/modules/lineup-sync/transport.js';
import {collect,reports,originSchema} from '../../apps/api/dist/modules/lineup-sync/snapshot.js';
import {deliver} from '../../apps/api/dist/modules/lineup-sync/registry.js';
import {liveCatalogueProvider} from '../../apps/api/dist/modules/upcoming/catalogue-service.js';
import {decide,stamp,hash,fingerprint,projectRoles} from './decisions.mjs';
import {readReports,readSigned,describe,publishPeer,requireMatch} from './exchange.mjs';
import {receive} from './apply.mjs';
import {exchangeScoped} from './scoped.mjs';

const json=async path=>JSON.parse(await readFile(path,'utf8'));
export async function assertTargetDatabase(db,expected){
  const [row]=(await sql`SELECT current_database() AS name`.execute(db)).rows;
  requireMatch(row?.name===expected,'target_database');
}
async function save(path,data){
  const tmp=path+'.'+randomUUID();
  await writeFile(tmp,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});await rename(tmp,path);
}
async function optional(path,fallback){
  try{return await json(path);}catch(e){if(e.code==='ENOENT')return fallback;throw e;}
}
async function readOnly(db,fn){
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);return fn(tx);
  });
}
async function own(local,remote,origin,send,key){
  const rows=await collect(local);
  const items=send&&rows.length?(await deliver(local,remote,origin)).items:rows;
  const ownReports=await readOnly(remote,tx=>readReports(tx,origin));
  if(!items.length&&!ownReports){
    return {data:{rows:[],main:null},reports:{entries:[],scoped:0,standalone:0}};
  }
  const files=reports(origin,items);
  for(const [format,which] of [['shared-confirmed-lineups-v1','main'],['shared-lineup-selections-v1','extra']]){
    const f=files.find(t=>t.format===format);
    requireMatch(f&&ownReports&&hash(JSON.stringify(f))===ownReports[which],'publish_pending');
  }
  const data=await readOnly(local,tx=>describe(tx,ownReports));
  if(send)await publishPeer(remote,data,key);
  return {data,reports:ownReports};
}

export async function exchange({local,remote,origin,peer,operations,publicKey,key,apply,base={},choices={},fetchProfile,checkpoint}){
  requireMatch(originSchema.parse(origin)!==originSchema.parse(peer),'same_device');
  requireMatch(publicKey||peer==='pc1'&&operations,'untrusted_peer');
  const self=await own(local,remote,origin,apply,key);
  const foreign=await readOnly(remote,async tx=>{
    const report=await readReports(tx,peer);requireMatch(report,'peer_not_published');
    if(publicKey)return {data:await readSigned(tx,report,publicKey),report};
    const replica=operations();
    try{return {data:await readOnly(replica,db=>describe(db,report)),report};}
    finally{await replica.destroy();}
  });
  const result={origin,peer,apply,at:new Date().toISOString(),source:foreign.data.main,
    local:self.data.main,scoped:[self.reports.scoped,foreign.report.scoped],
    standalone:[self.reports.standalone,foreign.report.standalone],teams:[]};
  const support=(await sql`SELECT to_regclass('public.player_comparison_accounts') IS NOT NULL AS enabled`.execute(local)).rows[0];
  const links=new Set(!support.enabled?[]:(await sql`SELECT p.opendota_account_id::text AS a,q.opendota_account_id::text AS b
    FROM player_comparison_accounts c JOIN players p ON p.id=c.primary_id JOIN players q ON q.id=c.additional_id
    JOIN app_users o ON o.id=c.owner_id AND o.is_active AND o.account_role='owner'
    WHERE c.revoked_at IS NULL AND c.confirmed_at<clock_timestamp()`.execute(local)).rows.map(r=>[r.a,r.b].sort().join('/')));
  const ids=new Set([...self.reports.entries,...foreign.report.entries].map(r=>r.id));
  const pending=[];
  for(const id of ids){
    const from=foreign.data.rows.find(r=>r.id===id),to=self.data.rows.find(r=>r.id===id);
    const missingLocal=!to&&self.reports.entries.some(e=>e.id===id);
    const missingPeer=!from&&foreign.report.entries.some(e=>e.id===id);
    const status=missingLocal||missingPeer?'unverified':!from?'waiting':decide(to,from,base[id],links,choices[id]);
    const entry={id,name:to?.name??from?.name,status,local:to&&stamp(to),peer:from&&stamp(from)};
    result.teams.push(entry);
    if(status==='same'||status==='linked')base[id]={local:stamp(to),peer:stamp(from),linked:status==='linked'};
    if(status==='import'&&apply)pending.push({to,from,entry,target:projectRoles(to,from,links)});
  }
  if(apply&&pending.length){
    const latest=await readOnly(remote,tx=>readReports(tx,peer));
    requireMatch(latest?.main===foreign.data.main&&latest.extra===foreign.data.extra,'peer_outdated');
    for(const {to,from,entry,target} of pending){
      try{await receive(local,to,target,fetchProfile,from);entry.status='checking';}
      catch(e){
        entry.status='review';
        entry.reason=['identity_conflict','needs_profile','profile_mismatch','local_changed','link_conflict','team_conflict',
          'role_changed','organization_changed','scoped_revision','needs_card','template_withdrawal','profile_budget'].includes(e.message)?
          e.message:'apply_failed';
        if(process.env.NODE_ENV==='test')console.error(e.name,e.code,e.stack?.split('\n').filter(l=>l.includes('lineup-peer/')).slice(0,3));
      }
    }
    const after=await own(local,remote,origin,true,key);result.local=after.data.main;
    for(const {from,entry,target} of pending.filter(p=>p.entry.status==='checking')){
      const row=after.data.rows.find(r=>r.id===entry.id);
      requireMatch(row&&fingerprint(row)===fingerprint(target),'readback');
      entry.local=stamp(row);entry.status='applied';
      base[entry.id]={local:stamp(row),peer:stamp(from),linked:target!==from};
    }
  }
  if(apply&&checkpoint)await checkpoint(base,result);
  return result;
}
async function run(){
  const [mode,settings]=process.argv.slice(2);
  requireMatch(process.argv.length===4&&['init','check','sync'].includes(mode),'arguments');
  const cfg=readConfig(process.env),origin=originSchema.parse(cfg.LINEUP_SYNC_ORIGIN);
  const file=resolve(settings),directory=dirname(file);
  const idPath=resolve(directory,origin+'.pem');
  if(mode==='init'){
    await mkdir(directory,{recursive:true,mode:0o700});
    try{await writeFile(idPath,generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600,flag:'wx'});}
    catch(e){if(e.code!=='EEXIST')throw e;}
  }
  const key=createPrivateKey(await readFile(idPath));
  requireMatch(key.asymmetricKeyType==='ed25519','device_key');
  const ownKey=createPublicKey(key).export({format:'der',type:'spki'}).toString('base64');
  if(mode==='init'){console.log({origin,publicKey:ownKey});return;}
  const options=await json(file),peer=originSchema.parse(options.peer);
  const ops=options.source==='operations'&&peer==='pc1'&&!options.publicKey;
  requireMatch(options.origin===origin&&options.database===cfg.LINEUP_SYNC_DATABASE&&ownKey===options.ownKey&&
    (ops||options.source==='signed'&&options.publicKey&&options.publicKey!==ownKey),'device_config');
  const statePath=resolve(directory,origin+'-'+peer+'.json');
  const context=hash(JSON.stringify([origin,peer,options.database,ownKey,options.publicKey??'operations']));
  const local=createDatabase(cfg.DATABASE_URL);
  try{
    await assertTargetDatabase(local,options.database);
    await local.transaction().execute(async lock=>{
      const [{ok}]=(await sql`SELECT pg_try_advisory_xact_lock(hashtextextended('owner-lineup-peer',0)) AS ok`.execute(lock)).rows;
      requireMatch(ok,'busy');
      const saved=await optional(statePath,{context,base:{}});requireMatch(saved.context===context,'pair_changed');
      const scopedKey=options.publicKey??options.scopedPublicKey;
      const scopedContext=options.tournamentRoles===true?hash(JSON.stringify([origin,peer,scopedKey])):saved.scopedContext;
      if(options.tournamentRoles===true)requireMatch(scopedKey&&(!saved.scopedContext||saved.scopedContext===scopedContext),'scoped_pair_changed');
      const scopedBase=saved.scopedBase??{};
      const provider=liveCatalogueProvider(cfg.DATABASE_URL);
      let budget=3;
      const fetchProfile=async id=>{requireMatch(budget>0,'profile_budget');budget--;return provider('player:'+id);};
      const result=await withRegistry(cfg.RESEARCH_DATABASE_URL,cfg.LINEUP_SYNC_SSH_DIR,async(remote,operations)=>{
        const result=await exchange({local,remote,origin,peer,key,publicKey:options.publicKey,operations:ops?operations:null,apply:mode==='sync',
          base:saved.base,choices:options.choices,fetchProfile:options.verifyProfiles===true?fetchProfile:null,
          checkpoint:(base,result)=>save(statePath,{context,base,scopedContext,scopedBase,result})});
        if(options.tournamentRoles===true){
          result.tournaments=await exchangeScoped({local,remote,origin,peer,key,publicKey:scopedKey,apply:mode==='sync',base:scopedBase});
          // A scoped receipt changes the shared selections report. Refresh the V1
          // signature too, so older receivers do not wait an extra cycle.
          if(mode==='sync'&&result.tournaments.items.some(item=>item.status==='applied'))await own(local,remote,origin,true,key);
          if(mode==='sync')await save(statePath,{context,base:saved.base,scopedContext,scopedBase,result});
        }
        return result;
      });
      console.log(JSON.stringify({origin,peer,at:result.at,applied:mode==='sync',local:result.local,source:result.source,
        scoped:result.scoped,standalone:result.standalone,counts:result.teams.reduce((a,t)=>({...a,[t.status]:(a[t.status]??0)+1}),{}),
        details:result.teams.filter(t=>t.status!=='same').map(({id,name,status,reason})=>({id,name,status,reason})),
        ...(result.tournaments?{tournaments:{...result.tournaments,items:undefined,
          counts:result.tournaments.items.reduce((a,t)=>({...a,[t.status]:(a[t.status]??0)+1}),{}),
          details:result.tournaments.items.filter(t=>t.status!=='same')}}:{})}));
    });
  }finally{await local.destroy();}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  run().catch(e=>{
    const code=/^[a-z_]{2,40}$/.test(e.message)?e.message:'sync_failed';
    console.error('Обмен составами остановлен. Проверьте конфигурацию, источник и локальные привязки.',code,e.code??e.name);
    process.exitCode=1;
  });
}
