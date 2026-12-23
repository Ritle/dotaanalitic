import type {FastifyInstance} from 'fastify';
import type {Db} from '@dota/db';
import {version,type Item} from './snapshot.js';
import {deliver,SyncConflict} from './registry.js';
import {syncCatalogueEvidence,syncRosterEvidence} from './evidence.js';
import {syncPlayerAliases} from './aliases.js';
import {withOperations,withRegistry} from './transport.js';
import type {SyncStatus} from './contract.js';

type Settings={LINEUP_SYNC_ORIGIN?:string;LINEUP_SYNC_SSH_DIR?:string;RESEARCH_DATABASE_URL?:string;LINEUP_SYNC_ALIASES?:boolean};
type Send=()=>Promise<Item[]>;

export class LineupSender{
  private timer?:ReturnType<typeof setTimeout>;
  private active?:Promise<void>;
  private stopped=true;
  private dirty=true;
  private lastVersion='';
  private retryAt=0;
  private recheckAt=0;
  private failures=0;
  status:SyncStatus={state:'pending',verifiedAt:null,items:[]};
  constructor(private readVersion:()=>Promise<string>,private send:Send){}
  start(){this.stopped=false;this.schedule(0);}
  private schedule(ms:number){
    clearTimeout(this.timer);
    if(!this.stopped&&!this.active)this.timer=setTimeout(()=>void this.tick(),ms);
  }
  wake(){
    if(this.stopped)return;
    this.dirty=true;
    this.schedule(150);
  }
  async stop(){this.stopped=true;clearTimeout(this.timer);await this.active;}
  tick(){
    if(!this.active)this.active=this.run().finally(()=>{
      this.active=undefined;
      this.schedule(this.dirty?150:5000);
    });
    return this.active;
  }
  private async run(){
    this.dirty=false;
    try{
      const stamp=await this.readVersion();
      if(stamp!==this.lastVersion){
        this.lastVersion=stamp;
        this.retryAt=this.recheckAt=this.failures=0;
        this.status={state:'pending',verifiedAt:null,items:[]};
      }
      if(Date.now()<Math.max(this.retryAt,this.recheckAt))return;
      this.status.state='sending';
      const rows=await this.send();
      if(stamp!==await this.readVersion()){
        this.status={state:'pending',verifiedAt:null,items:[]};
        this.dirty=true;
        return;
      }
      this.status={state:'synced',verifiedAt:new Date().toISOString(),
        items:rows.map(r=>'openDotaTeamId' in r?
          {teamId:r.teamId,roleRevision:r.roleRevision,state:r.separateRoles?'roles':'unverified'}:
          {teamId:r.teamId,providerTeamId:r.providerTeamId,tournamentId:r.tournamentId,
          bindingRevision:r.bindingRevision,roleRevision:r.roleRevision,
          state:r.lineup?'full':r.separateRoles?'separate':r.accounts?'accounts':'unverified'})};
      this.retryAt=this.failures=0;
      this.recheckAt=Date.now()+900000;
    }catch(error){
      const conflict=error instanceof SyncConflict;
      this.status.state=conflict?'conflict':'retry';
      this.recheckAt=0;
      this.retryAt=Date.now()+(conflict?900000:Math.min(300000,5000*2**Math.min(6,this.failures++)));
    }
  }
}

export function registerLineupSync(app:FastifyInstance,local:Db,config:Settings){
  const origin=config.LINEUP_SYNC_ORIGIN,address=config.RESEARCH_DATABASE_URL;
  const sender=origin&&address?new LineupSender(()=>version(local),async()=>{
    const [publication,evidence]=await Promise.allSettled([
      withRegistry(address,config.LINEUP_SYNC_SSH_DIR,remote=>deliver(local,remote,origin)),
      origin==='pc1' ? withOperations(address,config.LINEUP_SYNC_SSH_DIR,async remote=>{
        const roster=await syncRosterEvidence(local,remote);
        // A missing catalogue card must not invalidate an unrelated saved lineup.
        const catalogue=await syncCatalogueEvidence(local,remote).catch(()=>({state:'failed'}));
        if(catalogue.state!=='synced')app.log.warn({event:'lineup_catalogue_sync_incomplete',catalogue});
        if(!config.LINEUP_SYNC_ALIASES)return {...roster,catalogue};
        const aliases=await syncPlayerAliases(local,remote).catch(()=>({state:'failed'}));
        if(aliases.state!=='synced')app.log.warn({event:'lineup_alias_sync_incomplete',aliases});
        return {...roster,catalogue,aliases};
      }) : Promise.resolve(null)
    ]);
    if(publication.status==='rejected')throw publication.reason;
    if(evidence.status==='rejected')throw evidence.reason;
    const result=publication.value;
    app.log.info({event:'lineup_sync_verified',origin,evidence:evidence.value,teams:result.items.length,
      reports:result.published.map(p=>({format:p.report.format,sha256:p.digest,changed:p.changed}))});
    return result.items;
  }):null;
  if(sender){
    // No upstream side effects for in-process API tests or an unsuccessful listen.
    app.addHook('onListen',async()=>{sender.start();});
    app.addHook('onResponse',async(req,reply)=>{
      if(req.method==='POST'&&reply.statusCode<300&&req.ownerSession?.role==='owner')sender.wake();
    });
    app.addHook('onClose',async()=>sender.stop());
  }
  app.get('/api/v1/lineup-sync',{config:{rateLimit:{max:60,timeWindow:'1 minute'}}},async(req,reply)=>{
    if(req.ownerSession?.role!=='owner')return reply.code(403).send({error:{code:'OWNER_REQUIRED',message:'Только для владельца.',requestId:req.id}});
    return sender?.status??{state:'disabled',verifiedAt:null,items:[]};
  });
}
