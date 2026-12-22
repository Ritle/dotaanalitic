import {z} from 'zod';
import {CatalogIdSchema, IdentityTimeSchema, Steam32Schema, type RosterCatalogueCandidate} from '@dota/contracts';
import {catalogueFormat,latestCatalogueEntry,readCatalogueBody,sql, type Db} from '@dota/db';
import {discoveryQuery} from '@dota/ingestion';

const name=z.string().max(256);
const origin=z.enum(['pc1','pc2']);
export const catalogueSnapshot=z.object({
  format:z.literal(catalogueFormat),
  teams:z.array(z.object({provider:z.enum(['opendota','pandascore']),teamId:CatalogIdSchema,
    observations:z.array(z.object({origin,name,tag:name.nullable(),recordedAt:IdentityTimeSchema})).min(1).max(2)})),
  players:z.array(z.object({accountId:Steam32Schema,
    observations:z.array(z.object({origin,nickname:name,aliases:z.array(name),recordedAt:IdentityTimeSchema,
      identityStatus:z.enum(['verified','unknown','conflict'])})).min(1).max(2)}))
}).refine(data=>new Set(data.players.map(p=>p.accountId)).size===data.players.length&&
  new Set(data.teams.map(t=>t.provider+':'+t.teamId)).size===data.teams.length,'Duplicate catalogue identity');

export async function readSharedCatalogue(db:Db){
  return db.transaction().execute(async tx=>{
    await sql`SET LOCAL statement_timeout = '2s'`.execute(tx);
    const entry=await latestCatalogueEntry(tx);
    if(!entry)return null;
    return {name:entry.name,sha256:entry.sha256,publishedAt:entry.publishedAt,data:catalogueSnapshot.parse(await readCatalogueBody(tx,entry.sha256))};
  });
}

type Snapshot=Awaited<ReturnType<typeof readSharedCatalogue>>;

/** Search hints only. Numeric player verification and team confirmation use the usual provider path. */
export class SharedCatalogueSearch{
  private cached:Snapshot=null;
  private refreshAfter=0;
  private pending?:Promise<void>;
  constructor(private readonly load:()=>Promise<Snapshot>){}

  async search(kind:'players'|'teams',query:string){
    const key=discoveryQuery(query);
    if(!key)return null;
    if(Date.now()>=this.refreshAfter){
      this.pending??=this.load().then(value=>{
        this.cached=value;
        this.refreshAfter=Date.now()+5*60_000;
      }).catch(()=>{
        this.cached=null;
        this.refreshAfter=Date.now()+60_000;
      }).finally(()=>{this.pending=undefined;});
      await this.pending;
    }
    const report=this.cached;
    if(!report)return null;
    const items:RosterCatalogueCandidate[]=[];
    const reason='Общий каталог ПК1 и ПК2';
    if(kind==='players'){
      for(const player of report.data.players){
        if(player.observations.some(o=>o.identityStatus==='conflict'))continue;
        const found=player.observations.find(o=>o.identityStatus==='verified'&&
          [o.nickname,...o.aliases].some(alias=>discoveryQuery(alias)===key));
        if(found){
          const alias=found.aliases.find(n=>discoveryQuery(n)===key);
          items.push({id:player.accountId,name:found.nickname,teamId:null,teamName:null,
            ...(alias?{aliases:[alias]}:{}),discovery:true,reason,observedAt:found.recordedAt});
        }
      }
    }else{
      const numeric=CatalogIdSchema.safeParse(query).success;
      for(const team of report.data.teams){
        if(team.provider!=='opendota')continue;
        const found=team.observations.find(o=>numeric?team.teamId===query:
          [o.name,o.tag??''].some(alias=>discoveryQuery(alias)===key));
        if(found)items.push({id:team.teamId,name:found.name,teamId:null,teamName:null,
          provider:'opendota',reason,observedAt:found.recordedAt});
      }
    }
    return items.length?{items:items.slice(0,25),source:'shared_registry' as const,sourceEndpoint:report.name,
      fetchedAt:report.publishedAt,payloadSha256:report.sha256,registrySha256:null}:null;
  }
}
