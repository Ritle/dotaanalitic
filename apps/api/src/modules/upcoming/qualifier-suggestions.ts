import {PandaScoreQuotaRepository,sql,type Db} from '@dota/db';
import {DurablePandaScoreBudget,LeaguesSchema,PandaScoreClient,PandaScoreError} from '@dota/ingestion';
import type {z} from 'zod';
import type {QualifierSuggestionSchema} from './qualifier-contract.js';

type Suggestion=z.infer<typeof QualifierSuggestionSchema>;
type Stage=Awaited<ReturnType<PandaScoreClient['getTournamentStage']>>['data'];
type League=z.infer<typeof LeaguesSchema>[number];
const empty:Suggestion={status:'unavailable',period:null,candidates:[],stageFetchedAt:null,catalogueFetchedAt:null};
const roman=['i','ii','iii','iv','v','vi','vii','viii','ix','x','xi','xii','xiii','xiv','xv','xvi','xvii','xviii','xix','xx'];

function tokens(name:string){
  return (name.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[]).map(word=>{
    if(word==='qualifiers'||word==='qualification')return 'qualifier';
    const index=roman.indexOf(word);
    return index<0?word:String(index+1);
  });
}

export function isClosedQualifier(stage:Stage){
  const words=tokens([stage.serie.full_name,stage.name].join(' '));
  return words.includes('closed')&&words.includes('qualifier')&&!words.includes('open');
}

export function leagueCandidates(stage:Stage,leagues:League[]){
  const series=tokens(stage.serie.full_name??'');
  const season=tokens(stage.serie.season??'');
  if(!isClosedQualifier(stage)||season.length!==1||!/^\d+$/.test(season[0]!))return [];
  const league=tokens(stage.league.name);
  if(!league.length)return [];
  const allowed=new Set([...league,...series,...season,...tokens(stage.name??''),'qualifier','season']);
  return leagues.flatMap(row=>{
    if(!row.name)return [];
    const words=tokens(row.name);
    // Keep shared regional qualifier leagues as suggestions. Never drop edition or region words to force a match.
    if(!league.every(w=>words.includes(w))||!words.includes(season[0]!)||!words.includes('qualifier')||
      !words.every(w=>allowed.has(w)))return [];
    return [{id:row.leagueid,name:row.name}];
  }).sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
}

export class QualifierSuggestions{
  private readonly cache=new Map<string,{expires:number;result:Promise<Suggestion>}>();
  constructor(private readonly db:Db,private readonly token?:string,private readonly fetcher?:(url:URL,init:RequestInit)=>Promise<Response>){}
  read(id:string){
    const now=Date.now();
    const existing=this.cache.get(id);
    if(existing&&existing.expires>now)return existing.result;
    if(this.cache.size>=128)this.cache.delete(this.cache.keys().next().value!);
    const result=this.load(id).catch(error=>{this.cache.delete(id);throw error;});
    this.cache.set(id,{expires:now+5*60_000,result});
    return result;
  }

  private async load(id:string):Promise<Suggestion>{
    if(!this.token)return empty;
    let observed:Awaited<ReturnType<PandaScoreClient['getTournamentStage']>>;
    try{
      const client=new PandaScoreClient({apiToken:this.token,maxRequests:1},{
        fetch:this.fetcher,budget:new DurablePandaScoreBudget(new PandaScoreQuotaRepository(this.db))
      });
      observed=await client.getTournamentStage(id);
    }catch(error){
      if(error instanceof PandaScoreError)return empty;
      throw error;
    }
    const stage=observed.data,stageFetchedAt=observed.source.fetchedAt;
    if(!isClosedQualifier(stage))return {...empty,status:'not_closed',stageFetchedAt};
    const {begin_at:fromAt,end_at:untilAt}=stage;
    const period=fromAt&&untilAt&&untilAt>fromAt&&Date.parse(untilAt)-Date.parse(fromAt)<=90*86400000?{fromAt,untilAt}:null;
    const {rows:[latest]}=await sql<{source_payload:unknown;fetched_at:Date}>`
      SELECT source_payload,fetched_at FROM provider_reference_snapshots
      WHERE provider='opendota' AND endpoint='/leagues' AND fetched_at<=now()
      ORDER BY fetched_at DESC,id DESC LIMIT 1`.execute(this.db);
    const catalogue=LeaguesSchema.safeParse(latest?.source_payload);
    return {status:'closed',period,stageFetchedAt,catalogueFetchedAt:latest&&catalogue.success?latest.fetched_at.toISOString():null,
      candidates:catalogue.success?leagueCandidates(stage,catalogue.data):[]};
  }
}
