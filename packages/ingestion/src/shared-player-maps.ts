import {createHash} from 'node:crypto';
import {sql, type Db} from '@dota/db';
import {z} from 'zod';
import {completedObservation, parseSource, sideOf} from './quality.js';
import {MatchSourceSchema, ProviderIdSchema} from './opendota/schemas.js';
import {OPENDOTA_ADAPTER_VERSION, type ProviderObservation} from './opendota/client.js';

const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const replayAdapter='opendota-projection-replay-v1';
const envelope=z.object({
  format:z.literal('shared-player-map-v1'),
  matchId:ProviderIdSchema,
  fetchedAt:z.iso.datetime({precision:3}),
  originalSha256:z.string().regex(/^[0-9a-f]{64}$/),
  projection:z.record(z.string(),z.unknown())
}).strict();
export type SharedPlayerMap=z.infer<typeof envelope>;

export function replaySharedPlayerMap(input:unknown,expectedId:string) {
  const record=envelope.parse(input);
  if(record.matchId!==expectedId)throw Error('shared_map_id_mismatch');
  const rawBody=JSON.stringify(record.projection);
  const observation={data:MatchSourceSchema.parse(record.projection),rawBody,source:{
    provider:'opendota' as const,endpoint:'/matches/'+expectedId,adapterVersion:replayAdapter,
    knownAt:null,fetchedAt:record.fetchedAt,payloadSha256:digest(rawBody),attempts:0,
    rateLimitRemaining:{minute:null,day:null,month:null}
  }};
  const {match,projection}=parseSource(observation,expectedId);
  const players=match?.players??[];
  if(!match || !completedObservation(match,record.fetchedAt) || typeof match.radiant_win!=='boolean' ||
    match.lobby_type!==1 || !match.leagueid || players.length!==10 ||
    players.some(p=>!p.account_id || !p.hero_id || !sideOf(p.player_slot)) ||
    new Set(players.map(p=>p.player_slot)).size!==10 || new Set(players.map(p=>p.hero_id)).size!==10 ||
    new Set(players.map(p=>p.account_id)).size!==10)throw Error('shared_map_incomplete');
  if(JSON.stringify(projection)!==rawBody || match.picks_bans?.some(a=>
    Object.keys(a).some(k=>!['hero_id','is_pick','order','team'].includes(k))))throw Error('shared_map_unexpected_fields');
  return observation;
}

/** Called after local acceptance. The remote payload contains only the importer projection. */
export function prepareSharedPlayerMap(id:string,observation:ProviderObservation<unknown>):SharedPlayerMap|null {
  if(observation.source.adapterVersion!==OPENDOTA_ADAPTER_VERSION)return null;
  const {match,source,projection}=parseSource(observation,id);
  if(!match)return null;
  const record:SharedPlayerMap={format:'shared-player-map-v1',matchId:id,
    fetchedAt:source.fetchedAt,originalSha256:source.payloadSha256,projection};
  try { replaySharedPlayerMap(record,id); } catch { return null; }
  return record;
}

export interface PlayerMapRegistry {
  find(ids:readonly string[]):Promise<Map<string,SharedPlayerMap>>;
  publish(map:SharedPlayerMap):Promise<void>;
  close():Promise<void>;
}

// Fixed-width, immutable directory entries. One batched lookup per discovery, irrespective of lineup size.
// Only directory-sized rows are inspected. Large research archives stay in TOAST.
const prefix=(id:string)=>'player-map-v1/'+ProviderIdSchema.parse(id).padStart(19,'0')+'/';
const keySize=prefix('1').length, indexSize=keySize+24+1+64;

export class SharedPlayerMapRegistry implements PlayerMapRegistry {
  constructor(private readonly db:Db,private readonly applicationDb?:Db) {}
  async find(ids:readonly string[]) {
    const result=new Map<string,SharedPlayerMap>();
    if(!ids.length)return result;
    const keys=ids.map(id=>Buffer.from(prefix(id)));
    const {rows}=await sql<{entry:Buffer;sha256:string;body:Buffer}>`
      WITH pointers AS (
        SELECT body,CASE WHEN octet_length(body)=${indexSize} THEN substring(body FROM 1 FOR ${keySize}) END AS map_key
        FROM public.research_artifacts
      ), entries AS (
        SELECT DISTINCT ON (map_key) body FROM pointers WHERE map_key IN (${sql.join(keys)})
        ORDER BY map_key,body DESC
      )
      SELECT e.body AS entry,a.sha256,a.body FROM entries e JOIN public.research_artifacts a
        ON a.sha256=convert_from(substring(e.body FROM ${indexSize-63}),'UTF8')
      WHERE octet_length(a.body)<=262144`.execute(this.db);
    for(const row of rows){
      if(digest(row.body)!==row.sha256)throw Error('shared_map_digest_mismatch');
      const map=envelope.parse(JSON.parse(row.body.toString('utf8')));
      if(!ids.includes(map.matchId)||row.entry.toString()!==prefix(map.matchId)+map.fetchedAt+'/'+row.sha256)
        throw Error('shared_map_index_mismatch');
      replaySharedPlayerMap(map,map.matchId);
      result.set(map.matchId,map);
    }
    // A PC can have newer local evidence than the other PC has published.
    // Refresh from the provider instead of replaying an older revision into that map.
    if(this.applicationDb && result.size){
      const local=await sql<{id:string;synced_at:Date|null}>`SELECT id,synced_at FROM matches
        WHERE id=ANY(${[...result.keys()]}::bigint[])`.execute(this.applicationDb);
      for(const row of local.rows){
        const shared=result.get(row.id);
        if(shared && row.synced_at && row.synced_at.toISOString()>shared.fetchedAt)result.delete(row.id);
      }
    }
    return result;
  }
  async publish(map:SharedPlayerMap) {
    replaySharedPlayerMap(map,map.matchId);
    const body=Buffer.from(JSON.stringify(map));
    if(body.length>262144)throw Error('shared_map_too_large');
    const sha=digest(body),entry=Buffer.from(prefix(map.matchId)+map.fetchedAt+'/'+sha);
    await sql`INSERT INTO public.research_artifacts(sha256,body)
      VALUES (${sha},${body}),(${digest(entry)},${entry}) ON CONFLICT (sha256) DO NOTHING`.execute(this.db);
  }
  close(){return this.db.destroy();}
}
