import type {z} from 'zod';
import {sql,PandaScoreQuotaRepository,type Db} from '@dota/db';
import {ArchiveEvidenceClient,DurablePandaScoreBudget,OpenDotaClient,PandaScoreClient,PostgresProviderBudget} from '@dota/ingestion';
import type {BracketCheckSchema} from './qualifier-contract.js';
import type {QualifierSuggestions} from './qualifier-suggestions.js';

type Report=z.infer<typeof BracketCheckSchema>;
type Candidate=Report['candidates'][number];
type Issue=Candidate['issues'][number];
type Series=Awaited<ReturnType<ArchiveEvidenceClient['getCurrentLeagueGrid']>>['series'];
type Meetings=Awaited<ReturnType<PandaScoreClient['getQualifierMeetings']>>['data'];
type Decision={panda:string;native:string;active:boolean};
type TeamLink=Pick<Decision,'panda'|'native'>;
type Grid={id:string;status:Candidate['status'];rows:Series};
type Evidence={period:Report['period'];checkedAt:string;meetings:Meetings|null;grids:Grid[];names:Map<string,string|null>};
export type QualifierGridClient=()=>Pick<ArchiveEvidenceClient,'getCurrentLeagueGrid'>;
function result(id:string,status:Candidate['status']):Candidate{
  return {id,status,matched:0,maps:0,unresolved:0,unidentified:0,bothConfirmed:0,oneConfirmed:0,ambiguous:[],issues:[]};
}
function pair(keys:(string|null)[]){
  const [a,b]=keys;
  return keys.length===2&&a&&b&&a!==b?JSON.stringify([a,b].sort()):null;
}
const day=(time:string|number)=>new Date(time).toISOString().slice(0,10);
function conflictingKeys(entries:[string,string|null][]){
  const first=new Map<string,string>(),conflicts=new Set<string>();
  for(const [id,key] of entries){
    if(!key)continue;
    if(first.has(key)&&first.get(key)!==id)conflicts.add(key);
    else first.set(key,id);
  }
  return conflicts;
}

// Day and pair identify a tentative fixture, while distinct played maps verify its coverage.
export function compareQualifierGrid(id:string,meetings:Meetings,rows:Series,names:Map<string,string|null>,decisions:Decision[]=[]):Candidate{
  const out=result(id,'compared');
  const mapIds=rows.flatMap(s=>s.match_ids??[]);
  if(new Set(mapIds).size!==mapIds.length||new Set(rows.map(s=>s.series_id)).size!==rows.length)return result(id,'unavailable');
  const grouped=new Map<string,typeof rows>();
  const ambiguous=new Map<string,string>();
  function addIssue(reason:Issue['reason'],segments:Series,meetingIds:string[]=[],options:{
    affected?:(string|null)[];links?:TeamLink[];mapCounts?:Issue['mapCounts'];
  }={}){
    const nativeIds=[...new Set(segments.flatMap(s=>[s.team_id_1,s.team_id_2]))];
    out.unresolved+=segments.length;
    const nativeTeams=nativeIds.map(id=>{
      const candidates=new Set(options.links?.filter(link=>link.native===id).map(link=>link.panda));
      const pandaTeamId=candidates.size===1?[...candidates][0]:undefined;
      return {id,name:names.get(id??'')??null,affected:!!options.affected?.includes(id)||candidates.size>0,pandaTeamId};
    });
    out.issues.push({reason,seriesIds:segments.map(s=>s.series_id),meetingIds,mapCounts:options.mapCounts,nativeTeams});
  }
  const active=meetings.filter(m=>m.status!=='canceled'&&!m.forfeit);
  const confirmed=new Map<string,string>(),reserved=new Set<string>(),rejected=new Set<string>();
  const shared=new Set<string>();
  for(const d of decisions){
    if(d.active){
      confirmed.set(d.panda,d.native);
      if(reserved.has(d.native))shared.add(d.native);
      reserved.add(d.native);
    }else rejected.add(d.panda+'/'+d.native);
  }
  const nameKey=(name:string|null|undefined)=>name?.trim()?'name:'+name.trim().toLowerCase():null;
  const pandaKey=(team:{id:string;name:string|null})=>confirmed.has(team.id)?'id:'+confirmed.get(team.id):nameKey(team.name);
  const nativeKey=(key:string|null)=>key&&reserved.has(key)?'id:'+key:nameKey(names.get(key??''));
  const pandaConflicts=conflictingKeys(active.flatMap(m=>m.opponents.map(t=>[t.opponent.id,pandaKey(t.opponent)] as [string,string|null])));
  const pandaNameConflicts=conflictingKeys(active.flatMap(m=>m.opponents.map(t=>[t.opponent.id,nameKey(t.opponent.name)] as [string,string|null])));
  const nativeIds=new Set(rows.flatMap(s=>[s.team_id_1,s.team_id_2]));
  const nativeConflicts=conflictingKeys([...nativeIds].flatMap(key=>key?[[key,nativeKey(key)] as [string,string|null]]:[]));
  const nativeNameConflicts=conflictingKeys([...nativeIds].flatMap(key=>key?[[key,nameKey(names.get(key))] as [string,string|null]]:[]));
  const fixtures=active.map(match=>{
    const keys=match.opponents.map(t=>pandaKey(t.opponent));
    return {match,keys,pair:pair(keys)};
  });
  for(const row of rows){
    const ids=[row.team_id_1,row.team_id_2];
    const labels=ids.map(nativeKey);
    const teams=pair(labels);
    const sharedIds=ids.filter(id=>id&&shared.has(id));
    const duplicateNames=ids.filter((_,i)=>{
      const key=labels[i];
      return key&&(pandaConflicts.has(key)||nativeConflicts.has(key));
    });
    const seriesDay=day(row.start_time*1000);
    const sameDay=fixtures.filter(f=>!f.match.begin_at||day(f.match.begin_at)===seriesDay);
    const byPair=teams?sameDay.filter(f=>f.pair===teams):[];
    // Check revoked pairs after aligning sides. A later confirmation supersedes the revocation.
    const revokedLinks=(f:typeof fixtures[number]):TeamLink[]=>f.match.opponents.flatMap(({opponent},i)=>{
      const nativeId=ids[labels.indexOf(f.keys[i]!)];
      return nativeId&&!confirmed.has(opponent.id)&&rejected.has(opponent.id+'/'+nativeId)?[{native:nativeId,panda:opponent.id}]:[];
    });
    const choices=byPair.filter(f=>!revokedLinks(f).length).map(f=>f.match);
    const identityConflict=sharedIds.length||duplicateNames.length;
    if(identityConflict||choices.length!==1||choices[0]!.status!=='finished'||!choices[0]!.begin_at){
      if(!teams)out.unidentified++;
      if(identityConflict||choices.length>1)for(const m of choices)ambiguous.set(m.id,m.opponents.map(o=>o.opponent.name).join(' — '));
      if(sharedIds.length)addIssue('shared_organization_id',[row],byPair.map(f=>f.match.id),{affected:sharedIds});
      else if(duplicateNames.length)addIssue('duplicate_name',[row],byPair.map(f=>f.match.id),{affected:duplicateNames});
      else if(!teams)addIssue('missing_team',[row],[],{affected:ids.filter((_,i)=>!labels[i]||labels[0]===labels[1])});
      else if(choices.length>1)addIssue('multiple_meetings',[row],choices.map(m=>m.id));
      else if(choices.length===1)addIssue('missing_meeting_result',[row],[choices[0]!.id]);
      else if(byPair.length)addIssue('revoked_link',[row],byPair.map(f=>f.match.id),{links:byPair.flatMap(revokedLinks)});
      else {
        const namesInGrid=ids.map(id=>nameKey(names.get(id??'')));
        const namePair=pair(namesInGrid);
        const sameNames=namePair?sameDay.filter(f=>pair(f.match.opponents.map(t=>nameKey(t.opponent.name)))===namePair):[];
        const mismatched=sameNames.flatMap(f=>f.match.opponents.flatMap(({opponent})=>{
          const key=nameKey(opponent.name);
          const nativeId=ids[namesInGrid.indexOf(key)];
          return nativeId&&((confirmed.has(opponent.id)&&confirmed.get(opponent.id)!==nativeId)||
            (reserved.has(nativeId)&&confirmed.get(opponent.id)!==nativeId))
            ?[{native:nativeId,panda:opponent.id,unambiguous:!!key&&!pandaNameConflicts.has(key)&&!nativeNameConflicts.has(key)}]:[];
        }));
        if(mismatched.length)addIssue('different_confirmed_id',[row],sameNames.map(f=>f.match.id),{
          affected:mismatched.map(link=>link.native),links:mismatched.filter(link=>link.unambiguous)
        });
        else addIssue('no_meeting',[row]);
      }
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
      const byId=m.opponents.filter(t=>confirmed.has(t.opponent.id)).length;
      if(byId===2)out.bothConfirmed++;
      if(byId===1)out.oneConfirmed++;
    }else{
      const reason=nativePairs.size!==1?'different_teams':count!==games.length?'map_count':'map_details';
      addIssue(reason,segments,[m.id],{mapCounts:{valve:count,pandaScore:games.length}});
    }
  }
  out.ambiguous=Array.from(ambiguous,([id,teams])=>({id,teams}));
  return out;
}

export class QualifierBracketChecks{
  private readonly cache=new Map<string,{until:number;pending:Promise<Evidence>}>();
  constructor(private readonly db:Db,private readonly suggestions:QualifierSuggestions,private readonly token?:string,
    private readonly fetcher?:(url:URL,init:RequestInit)=>Promise<Response>,
    private readonly grids:QualifierGridClient=()=>new ArchiveEvidenceClient({maxRequests:8})){}
  private evidence(id:string){
    const now=Date.now(),entry=this.cache.get(id);
    if(entry&&entry.until>now)return entry.pending;
    if(this.cache.size>=128)this.cache.delete(this.cache.keys().next().value!);
    const pending=this.load(id).catch(error=>{this.cache.delete(id);throw error;});
    this.cache.set(id,{until:now+5*60_000,pending});return pending;
  }
  async read(id:string,owner:string):Promise<Report>{
    const {period,checkedAt,meetings,names,grids}=await this.evidence(id);
    const finished=meetings?.filter(m=>m.status==='finished'&&!m.forfeit).length??null;
    const nativeIds=[...new Set(grids.flatMap(g=>g.rows.flatMap(s=>[s.team_id_1,s.team_id_2])).filter(id=>id!==null))];
    let decisions:Decision[]=[];
    if(nativeIds.length&&meetings){
      const pandaIds=[...new Set(meetings.flatMap(m=>m.opponents.map(t=>t.opponent.id)))];
      decisions=(await sql<Decision>`SELECT DISTINCT panda_team_id::text AS panda,opendota_team_id::text AS native,
        revoked_at IS NULL AS active FROM tournament_history_organizations WHERE owner_user_id=${owner}::uuid
        AND (panda_team_id=ANY(${pandaIds}::bigint[]) OR (revoked_at IS NULL AND opendota_team_id=ANY(${nativeIds}::bigint[])))`.execute(this.db)).rows;
    }
    return {period,checkedAt,finished,candidates:grids.map(g=>g.status==='compared'&&meetings?
      compareQualifierGrid(g.id,meetings,g.rows,names,decisions):result(g.id,g.status))};
  }
  private async load(id:string):Promise<Evidence>{
    const suggestion=await this.suggestions.read(id),period=suggestion.period;
    const evidence:Evidence={period,checkedAt:new Date().toISOString(),meetings:null,grids:[],names:new Map()};
    if(!this.token||suggestion.status!=='closed'||!period||!suggestion.candidates.length)return evidence;
    const panda=new PandaScoreClient({apiToken:this.token,maxRequests:1},{fetch:this.fetcher,
      budget:new DurablePandaScoreBudget(new PandaScoreQuotaRepository(this.db))});
    let meetings:Meetings;
    try{meetings=(await panda.getQualifierMeetings(id)).data;}catch{return evidence;}
    evidence.meetings=meetings;
    if(!meetings.some(m=>m.status==='finished'&&!m.forfeit))return evidence;
    const valve=this.grids();
    const rpm=Number(process.env.OPENDOTA_RPM_BUDGET??45);
    const od=new OpenDotaClient({apiKey:process.env.OPENDOTA_API_KEY,maxRequests:16,requestsPerMinute:rpm,attempts:1,maxWaitMs:4000},{
      signal:AbortSignal.timeout(30000),budget:new PostgresProviderBudget(this.db,{rpm,daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),
        monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)})});
    const {names,grids}=evidence;
    for(const candidate of suggestion.candidates){
      try{
        const grid=await valve.getCurrentLeagueGrid(candidate.id);
        const rows=grid.series.filter(s=>s.start_time*1000>=Date.parse(period.fromAt)&&s.start_time*1000<Date.parse(period.untilAt));
        if(!rows.length){
          grids.push({id:candidate.id,status:grid.series.length?'outside':'empty',rows});continue;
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
        grids.push({id:candidate.id,status:'compared',rows});
      }catch{grids.push({id:candidate.id,status:'unavailable',rows:[]});}
    }
    return evidence;
  }
}
