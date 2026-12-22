import {ScheduleCacheRepository,SchedulePageRepository,PandaScoreQuotaRepository,configuredScheduleAuthority,
  withScheduleAuthority,readSharedSchedulePage,resolveSharedPreparation,type Db} from '@dota/db';
import type {LiveScheduleService} from '../live/service.js';
import {PandaScoreClient,PandaScoreError,DurablePandaScoreBudget} from '@dota/ingestion';
import {ScheduleCacheDataSchema,ReviewableRostersSchema,UpcomingScheduleResponseSchema,UpcomingRostersResponseSchema,
  SchedulePageNumberSchema,SchedulePageCacheDataSchema,SchedulePageResponseSchema,schedulePageEndpoint,UpcomingMatchLinkSchema,
  TournamentRosterOptionsSchema,CatalogIdSchema,type SchedulePageResponse,type UpcomingScheduleResponse,type UpcomingRostersResponse,type UpcomingMatch} from '@dota/contracts';

export {DurablePandaScoreBudget};
type CachedSchedule={page:number|null;snapshot:{source:{fetchedAt:string};data:UpcomingMatch[]}};
function isUpcoming(match:UpcomingMatch,now:string){
  return match.status==='not_started'&&(match.scheduledAt===null||match.scheduledAt>now);
}

export class UpcomingService{
  private readonly cache:ScheduleCacheRepository;private readonly quota:PandaScoreQuotaRepository;private readonly pages:SchedulePageRepository;
  constructor(db:Db,private readonly token?:string,private readonly fetcher?:(url:URL,init:RequestInit)=>Promise<Response>,private readonly live?:Pick<LiveScheduleService,'read'>,
    private readonly authorityUrl=configuredScheduleAuthority(db)){
    this.cache=new ScheduleCacheRepository(db);this.quota=new PandaScoreQuotaRepository(db,authorityUrl);this.pages=new SchedulePageRepository(db);
  }
  schedule(refresh=false,page=1):Promise<SchedulePageResponse>{
    SchedulePageNumberSchema.parse(page);
    return page===1?this.load('schedule',refresh) as Promise<UpcomingScheduleResponse>:this.loadPage(page,refresh);
  }
  private validPage(payload:unknown,page:number,now:Date){
    const parsed=SchedulePageCacheDataSchema.safeParse(payload);
    return parsed.success&&parsed.data.source.endpoint===schedulePageEndpoint(page)&&parsed.data.source.fetchedAt<=now.toISOString()&&
      (!this.token||!JSON.stringify(parsed.data).includes(this.token.trim()))?parsed.data:null;
  }
  private async cachedSchedules(){
    const first=await this.schedule(),rows=await this.pages.cached();
    const pages:CachedSchedule[]=[
      ...(first.snapshot?[{page:1,snapshot:first.snapshot}]:[]),
      ...rows.flatMap(row=>{
        const snapshot=this.validPage(row.payload,row.page,row.now);
        return snapshot?[{page:row.page,snapshot}]:[];
      })
    ];
    // Roster lookup only: Live never enters the upcoming cache or schedule-target admission.
    const live=await this.live?.read(false);if(live?.status==='ready'&&live.snapshot)pages.push({page:null,snapshot:live.snapshot});
    return pages.sort((a,b)=>b.snapshot.source.fetchedAt.localeCompare(a.snapshot.source.fetchedAt)||(a.page??0)-(b.page??0));
  }
  private latestMatchEntries(pages:CachedSchedule[]){
    const matches=new Map<string,{match:UpcomingMatch;page:number|null}>();
    for(const {page,snapshot} of pages)for(const match of snapshot.data){
      if(!matches.has(match.providerMatchId))matches.set(match.providerMatchId,{match,page});
    }
    return matches;
  }
  async findMatch(id:string){return this.latestMatchEntries(await this.cachedSchedules()).get(id)?.match;}
  async linkedMatch(id:string){
    const entry=this.latestMatchEntries(await this.cachedSchedules()).get(id);
    if(!entry||entry.page===null||!isUpcoming(entry.match,new Date().toISOString()))return null;
    return UpcomingMatchLinkSchema.parse(entry);
  }
  async tournaments(){
    const pages=await this.cachedSchedules(),now=new Date().toISOString();
    type TournamentOption=ReturnType<typeof TournamentRosterOptionsSchema.parse>[number];
    const options=new Map<string,{label:string;opponents:Map<string,TournamentOption['opponents'][number]>;matches:TournamentOption['matches']}>();
    for(const {snapshot} of pages)for(const match of snapshot.data){
      const id=match.tournament.providerTournamentId;
      const entry=options.get(id)??{label:[match.league.name,match.eventSeries?.name,match.tournament.name].filter(Boolean).join(' · ')||id,opponents:new Map(),matches:[]};
      for(const team of match.opponents)if(!entry.opponents.has(team.providerTeamId))entry.opponents.set(team.providerTeamId,team);
      options.set(id,entry);
    }
    for(const {match,page} of this.latestMatchEntries(pages).values()){
      const {providerMatchId,opponents,scheduledAt}=match;
      if(page!==null&&scheduledAt&&isUpcoming(match,now)){
        options.get(match.tournament.providerTournamentId)!.matches.push({providerMatchId,scheduledAt,opponents});
      }
    }
    return TournamentRosterOptionsSchema.parse(Array.from(options,([id,entry])=>({id,label:entry.label,opponents:[...entry.opponents.values()],
      matches:entry.matches.sort((a,b)=>a.scheduledAt.localeCompare(b.scheduledAt)||a.providerMatchId.localeCompare(b.providerMatchId))})));
  }
  async tournament(id:string,refresh=false):Promise<UpcomingRostersResponse|null>{
    if(!(await this.cachedSchedules()).some(s=>s.snapshot.data.some(m=>m.tournament.providerTournamentId===id)))return null;
    return this.load('tournament:'+id,refresh) as Promise<UpcomingRostersResponse>;
  }
  /** Internal worker boundary: an explicitly selected tournament need not have next-round pairs yet. */
  cachedPreparationTournament(id:string):Promise<UpcomingRostersResponse>{
    CatalogIdSchema.parse(id);
    return this.load('tournament:'+id,false) as Promise<UpcomingRostersResponse>;
  }
  refreshTournamentForPreparation(id:string):Promise<UpcomingRostersResponse>{
    CatalogIdSchema.parse(id);
    return this.load('tournament:'+id,true) as Promise<UpcomingRostersResponse>;
  }
  private async loadPage(page:number,refresh:boolean):Promise<SchedulePageResponse>{
    const configured=Boolean(this.token||this.authorityUrl);
    if(refresh&&configured){
      const lease=await this.pages.claim(page);
      if(lease)try{
        const load=()=>this.provider().getUpcomingMatches(page);
        const observation=this.authorityUrl?await withScheduleAuthority(this.authorityUrl,
          db=>resolveSharedPreparation(db,page,load,this.token)):await load();
        if(this.token&&JSON.stringify(observation).includes(this.token.trim()))throw Error('credential_echo');
        await this.pages.publish(page,lease,observation,!!this.authorityUrl);
      }catch(e){await this.pages.fail(page,lease,e instanceof PandaScoreError?e.retryAfterMs??60000:60000);}
    }
    const row=await this.pages.read(page),snapshot=this.validPage(row.payload,page,row.now),refreshing=row.lease_until!==null;
    const reason=!configured?'not_configured':refreshing?'refresh_in_progress':row.failure_code?'source_unavailable':
      row.retry_at?'cooldown':row.payload!==null&&!snapshot?'invalid_cached_data':!snapshot?'not_loaded':null;
    return SchedulePageResponseSchema.parse({snapshot,status:snapshot?(row.expires_at!>row.now?'ready':'stale'):'unavailable',
      computedAt:row.now.toISOString(),expiresAt:row.expires_at?.toISOString()??null,retryAt:row.retry_at?.toISOString()??null,configured,refreshing,reason});
  }
  private provider(){
    if(!this.token)throw Error('source_unavailable');
    return new PandaScoreClient({apiToken:this.token,maxRequests:2},{fetch:this.fetcher,budget:new DurablePandaScoreBudget(this.quota)});
  }
  private async load(key:string,refresh:boolean){
    const schema=key==='schedule'?ScheduleCacheDataSchema:ReviewableRostersSchema;
    const sharedUrl=this.authorityUrl;
    const configured=Boolean(sharedUrl||this.token);
    if(refresh&&configured){
      const lease=await this.cache.claim(key);
      if(lease){
        try{
          const stage=key.slice('tournament:'.length);
          const load=()=>key==='schedule'?this.provider().getUpcomingMatches():this.provider().getPreparationRosters(stage);
          const observation=sharedUrl?await withScheduleAuthority<unknown>(sharedUrl,db=>key==='schedule'
            ?readSharedSchedulePage(db):resolveSharedPreparation(db,stage,load,this.token)):await load();
          const data=schema.parse(observation);
          if(this.token&&JSON.stringify(data).includes(this.token.trim()))throw new Error('credential_echo');
          await this.cache.publish(key,lease,data,true,!!sharedUrl);
        }catch(e){await this.cache.fail(key,lease,e instanceof PandaScoreError?e.retryAfterMs??60000:60000);}
      }
    }
    const row=await this.cache.read(key),parsed=schema.safeParse(row.payload);
    const endpoint=key==='schedule'?'/dota2/matches/upcoming?sort=scheduled_at,id&page=1&per_page=20':`/tournaments/${key.slice('tournament:'.length)}/rosters`;
    const valid=parsed.success&&parsed.data.source.endpoint===endpoint&&parsed.data.source.fetchedAt<=row.now.toISOString()&&
      (!this.token||!JSON.stringify(parsed.data).includes(this.token.trim()));
    const snapshot=valid&&parsed.success?parsed.data:null,refreshing=row.lease_until!==null;
    const reason=!configured?'not_configured':refreshing?'refresh_in_progress':row.failure_code?'source_unavailable':
      row.retry_at?'cooldown':row.payload!==null&&!valid?'invalid_cached_data':!snapshot?'not_loaded':null;
    const response={snapshot,status:snapshot?(row.expires_at!>row.now?'ready':'stale'):'unavailable',computedAt:row.now.toISOString(),
      expiresAt:row.expires_at?.toISOString()??null,retryAt:row.retry_at?.toISOString()??null,configured,refreshing,reason};
    return key==='schedule'?UpcomingScheduleResponseSchema.parse(response):UpcomingRostersResponseSchema.parse(response);
  }
}
