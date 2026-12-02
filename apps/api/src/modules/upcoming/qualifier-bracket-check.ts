import type {z} from 'zod';
import {sql,PandaScoreQuotaRepository,type Db} from '@dota/db';
import {ArchiveEvidenceClient,DurablePandaScoreBudget,OpenDotaClient,PandaScoreClient,PostgresProviderBudget} from '@dota/ingestion';
import type {BracketCheckSchema} from './qualifier-contract.js';
import type {QualifierSuggestions} from './qualifier-suggestions.js';

type Report=z.infer<typeof BracketCheckSchema>;
type Candidate=Report['candidates'][number];
type Series=Awaited<ReturnType<ArchiveEvidenceClient['getCurrentLeagueGrid']>>['series'];
type Meetings=Awaited<ReturnType<PandaScoreClient['getQualifierMeetings']>>['data'];
export type QualifierGridClient=()=>Pick<ArchiveEvidenceClient,'getCurrentLeagueGrid'>;
function result(id:string,status:Candidate['status']):Candidate{
  return {id,status,matched:0,maps:0,unresolved:0,unidentified:0,ambiguous:[]};
}
function pair(names:(string|null|undefined)[]){
  const [a,b]=names.map(n=>n?.trim().toLowerCase()).sort();
  return names.length===2&&a&&b&&a!==b?JSON.stringify([a,b]):null;
}
const day=(time:string|number)=>new Date(time).toISOString().slice(0,10);
function conflictingNames(entries:[string,string|null|undefined][]){
  const first=new Map<string,string>(),conflicts=new Set<string>();
  for(const [id,label] of entries){
    const name=label?.trim().toLowerCase();
    if(!name)continue;
    if(first.has(name)&&first.get(name)!==id)conflicts.add(name);
    else first.set(name,id);
  }
  return conflicts;
}

// Day and pair identify a tentative fixture, while distinct played maps verify its coverage.
export function compareQualifierGrid(id:string,meetings:Meetings,rows:Series,names:Map<string,string|null>):Candidate{
  const out=result(id,'compared');
  const mapIds=rows.flatMap(s=>s.match_ids??[]);
  if(new Set(mapIds).size!==mapIds.length||new Set(rows.map(s=>s.series_id)).size!==rows.length)return result(id,'unavailable');
  const grouped=new Map<string,typeof rows>();
  const ambiguous=new Map<string,string>();
  const active=meetings.filter(m=>m.status!=='canceled'&&!m.forfeit);
  const pandaConflicts=conflictingNames(active.flatMap(m=>m.opponents.map(t=>[t.opponent.id,t.opponent.name] as [string,string|null])));
  const nativeIds=new Set(rows.flatMap(s=>[s.team_id_1,s.team_id_2]));
  const nativeConflicts=conflictingNames([...names].filter(([key])=>nativeIds.has(key)));
  for(const row of rows){
    const labels=[names.get(row.team_id_1??''),names.get(row.team_id_2??'')];
    const teams=pair(labels);
    const identityConflict=labels.some(label=>label && (pandaConflicts.has(label.trim().toLowerCase())||nativeConflicts.has(label.trim().toLowerCase())));
    const choices=teams?active.filter(m=>pair(m.opponents.map(t=>t.opponent.name))===teams &&
      (!m.begin_at||day(m.begin_at)===day(row.start_time*1000))):[];
    if(identityConflict||choices.length!==1||choices[0]!.status!=='finished'||!choices[0]!.begin_at){
      out.unresolved++;
      if(!teams)out.unidentified++;
      if(identityConflict||choices.length>1)for(const m of choices)ambiguous.set(m.id,m.opponents.map(o=>o.opponent.name).join(' — '));
      continue;
    }
    const matchId=choices[0]!.id;
    const segments=grouped.get(matchId)??[];
    segments.push(row);grouped.set(matchId,segments);
  }
  for(const m of active){
    const segments=grouped.get(m.id);
    if(!segments)continue;
    const games=m.games.filter(g=>g.status==='finished'&&!g.forfeit);
    const count=segments.reduce((n,s)=>n+(s.match_ids?.length??0),0);
    const nativePairs=new Set(segments.map(s=>JSON.stringify([s.team_id_1,s.team_id_2].sort())));
    if(nativePairs.size===1&&count>0&&segments.every(s=>s.match_ids?.length)&&count===games.length&&
      new Set(games.map(g=>g.id)).size===count&&new Set(games.map(g=>g.position)).size===count){
      out.matched++;out.maps+=count;
    }else out.unresolved+=segments.length;
  }
  out.ambiguous=Array.from(ambiguous,([id,teams])=>({id,teams}));
  return out;
}

export class QualifierBracketChecks{
  private readonly cache=new Map<string,{until:number;pending:Promise<Report>}>();
  constructor(private readonly db:Db,private readonly suggestions:QualifierSuggestions,private readonly token?:string,
    private readonly fetcher?:(url:URL,init:RequestInit)=>Promise<Response>,
    private readonly grids:QualifierGridClient=()=>new ArchiveEvidenceClient({maxRequests:8})){}
  read(id:string){
    const now=Date.now(),entry=this.cache.get(id);
    if(entry&&entry.until>now)return entry.pending;
    if(this.cache.size>=128)this.cache.delete(this.cache.keys().next().value!);
    const pending=this.load(id).catch(error=>{this.cache.delete(id);throw error;});
    this.cache.set(id,{until:now+5*60_000,pending});return pending;
  }
  private async load(id:string):Promise<Report>{
    const suggestion=await this.suggestions.read(id),period=suggestion.period;
    const report:Report={period,checkedAt:new Date().toISOString(),finished:null,candidates:[]};
    if(!this.token||suggestion.status!=='closed'||!period||!suggestion.candidates.length)return report;
    const panda=new PandaScoreClient({apiToken:this.token,maxRequests:1},{fetch:this.fetcher,
      budget:new DurablePandaScoreBudget(new PandaScoreQuotaRepository(this.db))});
    let meetings:Meetings;
    try{meetings=(await panda.getQualifierMeetings(id)).data;}catch{return report;}
    report.finished=meetings.filter(m=>m.status==='finished'&&!m.forfeit).length;
    if(!report.finished)return report;
    const valve=this.grids();
    const rpm=Number(process.env.OPENDOTA_RPM_BUDGET??45);
    const od=new OpenDotaClient({apiKey:process.env.OPENDOTA_API_KEY,maxRequests:16,requestsPerMinute:rpm,attempts:1,maxWaitMs:4000},{
      signal:AbortSignal.timeout(30000),budget:new PostgresProviderBudget(this.db,{rpm,daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),
        monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)})});
    const names=new Map<string,string|null>();
    for(const candidate of suggestion.candidates){
      try{
        const grid=await valve.getCurrentLeagueGrid(candidate.id);
        const rows=grid.series.filter(s=>s.start_time*1000>=Date.parse(period.fromAt)&&s.start_time*1000<Date.parse(period.untilAt));
        if(!rows.length){
          report.candidates.push(result(candidate.id,grid.series.length?'outside':'empty'));continue;
        }
        const needed=[...new Set(rows.flatMap(s=>[s.team_id_1,s.team_id_2]))].filter((key):key is string=>key!==null&&!names.has(key));
        if(needed.length){
          const local=await sql<{id:string;name:string}>`SELECT opendota_team_id::text AS id,name FROM teams
            WHERE opendota_team_id=ANY(${needed}::bigint[])`.execute(this.db);
          for(const row of local.rows)if(row.name.trim())names.set(row.id,row.name);
          for(const key of needed){
            if(names.has(key))continue;
            try{names.set(key,(await od.getTeam(key)).data.name??null);}
            catch{names.set(key,null);}
          }
        }
        report.candidates.push(compareQualifierGrid(candidate.id,meetings,rows,names));
      }catch{report.candidates.push(result(candidate.id,'unavailable'));}
    }
    return report;
  }
}
