import {computed,onBeforeUnmount,onMounted,ref,shallowRef,watch,type Ref} from 'vue';
import {RecentFiveSchema} from '@dota/contracts';
import {SteamRefreshSchema,type SteamProgress,type SteamRefresh,type TournamentTeamRolesPreparation}
 from '../../api/src/modules/catalog/lineup-templates-contract';
import {ownerAuth} from './auth';
import {CatalogRequestError,readCatalog} from './catalog';

type Ready=Extract<SteamProgress,{status:'ready'}>;
const key=(name:string)=>name.normalize('NFKC').trim().toLowerCase();
export function nextSteamReadAt(progress:Ready,next:number){
 const pending=progress.accounts.filter(a=>a.state!=='matched'&&a.state!=='no_match');
 if(!pending.length)return null;
 const due=Math.min(...pending.map(a=>a.at?Date.parse(a.at):next));
 return Math.max(next,due,progress.pause?Date.parse(progress.pause.until):0);
}

export function mergeSteamHints(team:TournamentTeamRolesPreparation,current:Ready,update:SteamRefresh){
 const {progress,aliases}=update;
 if(progress.status!=='ready'||progress.asOf<current.asOf||progress.accounts.length!==current.accounts.length||
   !current.accounts.every(a=>progress.accounts.some(b=>a.accountId===b.accountId)))throw Error('wrong_snapshot');
 const names=new Set(team.players.flatMap(p=>p.status!=='linked'&&p.name?[key(p.name)]:[]));
 const linked=new Set(team.players.filter(p=>p.status==='linked').flatMap(p=>p.candidates.map(c=>c.id)));
 const states=new Map(progress.accounts.map(a=>[a.accountId,a.state]));
 return team.recentFives?.map(five=>{
  const side=five.map.sides.find(s=>s.side===five.side);
  const ids=new Set(side?.players?.map(p=>p.accountId));
  const labels=five.labels.filter(l=>l.source!=='steam_alias'||!states.has(l.accountId)||states.get(l.accountId)==='refresh');
  const resolved=new Set(labels.filter(l=>l.source!=='stratz'&&names.has(key(l.name))).map(l=>l.accountId));
  for(const alias of aliases){
   if(!ids.has(alias.accountId)||linked.has(alias.accountId)||resolved.has(alias.accountId)||!names.has(key(alias.name)))continue;
   labels.push({...alias,source:'steam_alias'});
  }
  const checkedAt=labels.reduce((time,l)=>l.observedAt>time?l.observedAt:time,five.checkedAt);
  return RecentFiveSchema.parse({...five,labels,checkedAt});
 });
}

// The editable selections and the map currently being reviewed stay outside this snapshot.
export function useSteamChecks(props:{team:TournamentTeamRolesPreparation;path:string},paused:Ref<boolean>){
 const progress=shallowRef(props.team.steamProgress),fives=shallowRef(props.team.recentFives);
 const notice=ref(''),visible=ref(!document.hidden);
 const visibility=()=>{visible.value=!document.hidden;};
 onMounted(()=>document.addEventListener('visibilitychange',visibility));
 onBeforeUnmount(()=>document.removeEventListener('visibilitychange',visibility));
 const active=computed(()=>visible.value&&!paused.value);
 watch([()=>props.team,()=>props.path],([team,path],_,dispose)=>{
  progress.value=team.steamProgress;fives.value=team.recentFives;notice.value='';
  const initial=team.steamProgress;
  if(initial?.status!=='ready')return;
  const accounts=initial.accounts.map(a=>a.accountId);
  let snapshot=initial,failures=0,next=Date.now()+60000,stopped=false;
  const stop=watch(active,(enabled,__,cleanup)=>{
   if(!enabled||stopped)return;
   const pending=new AbortController();
   let timer:ReturnType<typeof setTimeout>;
   cleanup(()=>{clearTimeout(timer);pending.abort();});
   function schedule(){
    const at=nextSteamReadAt(snapshot,next);
    if(at===null)return;
    // Long monthly pauses may exceed the browser's signed 32-bit timer range.
    const wait=at-Date.now();
    timer=wait>2147483647?setTimeout(schedule,2147483647):setTimeout(refresh,Math.max(0,wait));
   }
   async function refresh(){
    if(pending.signal.aborted||!active.value)return;
    next=Date.now()+60000;
    try{
     const update=await readCatalog(path+'/steam-progress',SteamRefreshSchema,
      AbortSignal.any([pending.signal,AbortSignal.timeout(15000)]),{
       method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},
       body:JSON.stringify({rosterSha256:team.rosterSha256,accounts})});
     if(pending.signal.aborted||!active.value)return;
     if(update.progress.status!=='ready')throw Error('stale_queue');
     fives.value=mergeSteamHints(team,snapshot,update);
     progress.value=snapshot=update.progress;
     failures=0;notice.value='';
    }catch(error){
     if(pending.signal.aborted)return;
     if(!ownerAuth.value||error instanceof CatalogRequestError&&[400,403,404,409].includes(error.status)){
      stopped=true;
      notice.value='Проверка этой заявки больше недоступна. Ваш выбор остался в форме. Перед сохранением сверьте заявку.';
      return;
     }
     failures=Math.min(3,failures+1);
     notice.value='Не удалось обновить Steam. Показаны последние данные. Повторим автоматически.';
    }
    next=Date.now()+60000*2**failures;
    schedule();
   }
   schedule();
  },{immediate:true,flush:'sync'});
  dispose(stop);
 },{immediate:true});
 return {progress,fives,notice};
}
