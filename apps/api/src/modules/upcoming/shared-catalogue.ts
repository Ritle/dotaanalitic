import {createHash} from 'node:crypto';
import {z} from 'zod';
import {CatalogIdSchema, IdentityTimeSchema, Steam32Schema, type RosterCatalogueCandidate} from '@dota/contracts';
import {sql, type Db} from '@dota/db';
import {discoveryQuery} from '@dota/ingestion';

const format='shared-team-player-catalogue-v1';
const prefix=Buffer.from('{"format":"shared-research-report-v1","name":"dota-team-player-catalogue-');
const index=z.object({format:z.literal('shared-research-report-v1'), reportFormat:z.literal(format),
  name:z.string().regex(/^dota-team-player-catalogue-[a-zA-Z0-9._-]+\.json$/), sha256:z.string().regex(/^[a-f0-9]{64}$/)});
const name=z.string().max(256);
const origin=z.enum(['pc1','pc2']);
const snapshot=z.object({
  format:z.literal(format),
  teams:z.array(z.object({provider:z.enum(['opendota','pandascore']),teamId:CatalogIdSchema,
    observations:z.array(z.object({origin,name,tag:name.nullable(),recordedAt:IdentityTimeSchema})).min(1).max(2)})),
  players:z.array(z.object({accountId:Steam32Schema,
    observations:z.array(z.object({origin,nickname:name,aliases:z.array(name),recordedAt:IdentityTimeSchema,
      identityStatus:z.enum(['verified','unknown','conflict'])})).min(1).max(2)}))
}).refine(data=>new Set(data.players.map(p=>p.accountId)).size===data.players.length&&
  new Set(data.teams.map(t=>t.provider+':'+t.teamId)).size===data.teams.length,'Duplicate catalogue identity');
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

export async function readSharedCatalogue(db:Db){
  return db.transaction().execute(async tx=>{
    await sql`SET LOCAL statement_timeout = '2s'`.execute(tx);
    const {rows:[row]}=await sql<{body:Buffer;sha256:string;stored_at:Date}>`
      SELECT body,sha256,stored_at FROM public.research_artifacts
      WHERE CASE WHEN octet_length(body)<=4096 THEN substring(body FROM 1 FOR ${prefix.length}) END = ${prefix}
      ORDER BY stored_at DESC,sha256 LIMIT 1`.execute(tx);
    if(!row)return null;
    if(digest(row.body)!==row.sha256)throw Error('catalogue_index_digest');
    const entry=index.parse(JSON.parse(row.body.toString('utf8')));
    const {rows:[artifact]}=await sql<{body:Buffer}>`
      SELECT body FROM public.research_artifacts WHERE sha256=${entry.sha256}`.execute(tx);
    if(!artifact||digest(artifact.body)!==entry.sha256)throw Error('catalogue_payload_digest');
    return {data:snapshot.parse(JSON.parse(artifact.body.toString('utf8'))),sha256:entry.sha256,
      publishedAt:row.stored_at.toISOString(),name:entry.name};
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
        if(found)items.push({id:player.accountId,name:found.nickname,teamId:null,teamName:null,
          discovery:true,reason,observedAt:found.recordedAt});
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
