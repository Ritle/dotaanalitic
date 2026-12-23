<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref,watch} from 'vue';
import {CatalogIdSchema,RosterCatalogueSearchResultSchema,TournamentMapOrganizationsSchema,TournamentMapSuggestionsSchema,
 type RecentFive,type RosterCatalogueCandidate} from '@dota/contracts';
import {ownerAuth} from '../auth';
import {dateLabel,readCatalog} from '../catalog';
import {assignmentLabels,completeAssignments,mapAssignments,recentMatches,reviewTargetAvailable,tournamentChoices,type MapMember} from '../tournament-map-five';
import type {AccountReviewTarget} from '../../../api/src/modules/upcoming/account-evidence-contract';

const props=defineProps<{path:string;members:MapMember[];registry:string|null;teamName:string|null;target?:AccountReviewTarget;recent?:RecentFive}>();
const panel=ref<HTMLElement|null>(null);
const emit=defineEmits<{cancel:[];apply:[accounts:Record<string,RosterCatalogueCandidate>,registry:string|null,mapId:string]}>();
const mapId=ref(''),result=ref<RecentFive['map']|null>(null);
const cacheProvider=ref('OpenDota');
const side=ref<'radiant'|'dire'>();
const selected=ref<Record<string,string>>({});
const profiles=ref<Record<string,RosterCatalogueCandidate>>({});
const evidence=ref<Record<string,{registry:string|null;label:string}>>({});
const profileStatus=ref('');
const pending=new Map<string,Promise<RosterCatalogueCandidate>>();
let edited=false;
const busy=ref(''),error=ref('');
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
const validId=computed(()=>CatalogIdSchema.safeParse(mapId.value.trim()).success);
const players=computed(()=>result.value?.sides.find(s=>s.side===side.value)?.players??[]);
const spellings=computed(()=>!mapId.value&&props.recent?.map.mapId===result.value?.mapId?props.recent?.labels:undefined);
const lastReview=computed(()=>{
 if(!props.recent||!spellings.value||props.recent.side!==side.value)return null;
 const {lastReview,assignments}=recentMatches(props.recent,props.members);
 return lastReview&&players.value.every(p=>selected.value[p.accountId]===assignments[p.accountId])?lastReview:null;
});
const accountLabels=computed(()=>Object.fromEntries(players.value.map(({accountId:id})=>{
 const member=props.members.find(m=>m.current?.id===id);
 const candidate=props.members.find(m=>m.id===selected.value[id])?.candidates?.find(c=>c.id===id);
 const name=profiles.value[id]?.name||member?.current?.name||candidate?.name;
 const source=evidence.value[id]?'Профиль · '+evidence.value[id].label:
  member?.locked?'Аккаунт подтверждён':member?'Аккаунт из черновика':'Подсказка из каталога';
 return [id,name?{name,source}:null];
})));
const locked=computed(()=>props.members.filter(m=>m.locked));
const absent=computed(()=>locked.value.filter(m=>!players.value.some(p=>p.accountId===m.current?.id)));
const differs=computed(()=>absent.value.some(m=>!m.optional));
const requiredMissing=computed(()=>props.members.filter(m=>!m.optional&&!Object.values(selected.value).includes(m.id)));
const remaining=computed(()=>props.members.filter(m=>!m.locked&&!m.conflict&&!Object.values(selected.value).includes(m.id)));
const ready=computed(()=>completeAssignments(players.value,props.members,selected.value));
const post=(body:object)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
const cached=ref<ReturnType<typeof tournamentChoices>>();
const teamId=ref(''),notice=ref('Проверяем карты турнира на сервере…');
const team=computed(()=>cached.value?.teams.find(t=>t.id===teamId.value));
const sideName=computed(()=>result.value?.sides.find(s=>s.side===side.value)?.name?.trim()||'Без названия');
const targetAccount=computed(()=>!mapId.value&&props.target?.mapId===result.value?.mapId&&props.target?.side===side.value
 ?props.target?.accountId:undefined);
const options=computed(()=>cached.value?.choices.filter(o=>o.id===teamId.value)??[]);
const variants=computed(()=>[...(team.value?.fives??[])].map(five=>{
 const group=options.value.filter(o=>o.five===five);
 return {latest:group[0]!,count:group.length};
}));
onMounted(async()=>{
 if(props.recent){
  panel.value?.focus();
  result.value=props.recent.map;
  notice.value='Недавняя пятёрка · карт вместе '+props.recent.count+' · лиги '+props.recent.leagueIds.join(', ');
  choose(props.recent.side);
  return;
 }
 if(props.target)panel.value?.focus();
 try{
  const {status,list}=await readCatalog(props.path+'/tournament-maps',TournamentMapSuggestionsSchema,controller.signal,post({}));
  if(status==='unavailable')throw Error();
  if(!list||!list.maps.length){notice.value='Для турнира пока нет подходящих карт. Можно ввести ID вручную.';return;}
  if(!props.path.includes('/tournaments/'+list.tournamentId+'/'))throw Error();
  cacheProvider.value=list.maps[0]!.source.provider==='valve'?'Valve':'OpenDota';
  cached.value=tournamentChoices(list,props.teamName);
  notice.value=list.leagueName+' · карт в кэше '+list.maps.length+' · проверено '+dateLabel(list.checkedAt);
  if(props.target){
   if(mapId.value||busy.value||result.value)return;
   if(!reviewTargetAvailable(list,props.target)){
    error.value='Список карт изменился. Не удалось повторно найти аккаунт на указанной стороне. Выберите карту вручную.';
    return;
   }
   teamId.value=props.target.teamId;
   openChoice(props.target.mapId);
   return;
  }
  teamId.value=cached.value.suggested;
  if(!mapId.value&&!busy.value&&!result.value&&options.value[0]){
   openChoice(options.value[0].map.mapId);
   // Only the uniquely suggested team and a repeated, unchanged Valve five.
   if(cacheProvider.value==='Valve'&&variants.value.length===1&&options.value.length>=2&&!differs.value)
    void suggestProfiles();
  }
 }catch{notice.value='Карты турнира на сервере сейчас недоступны. Можно ввести ID вручную.';}
});
function clearResult(){result.value=null;side.value=undefined;error.value='';}
watch(mapId,clearResult,{flush:'sync'});
function openChoice(id:string){
 if(busy.value)return;
 const choice=options.value.find(o=>o.map.mapId===id);
 if(!choice)return clearResult();
 mapId.value='';result.value=choice.map;
 choose(choice.side);
}
function pickCached(event:Event){openChoice((event.target as HTMLSelectElement).value);}
async function lookup(){
 if(!validId.value||busy.value)return;
 const id=mapId.value.trim();
 busy.value='Получаем составы из OpenDota…';error.value='';result.value=null;side.value=undefined;
 try{
  const data=await readCatalog(props.path+'/map-organizations',TournamentMapOrganizationsSchema,controller.signal,post({mapId:id,includePlayers:true}));
  if(data.mapId!==id)throw Error();
  if(!controller.signal.aborted&&mapId.value.trim()===id)result.value=data;
 }catch{error.value='Не удалось получить карту. Проверьте ID и повторите поиск.';}
 finally{busy.value='';}
}
function choose(value:'radiant'|'dire'){
 side.value=value;error.value='';
 edited=false;
 selected.value=mapAssignments(players.value,props.members,profiles.value,props.recent&&spellings.value?assignmentLabels(props.recent):[]);
}
function assign(account:string,event:Event){
 selectMember(account,(event.target as HTMLSelectElement).value);
}
function selectMember(account:string,id:string){
 edited=true;
 for(const key of Object.keys(selected.value))if(selected.value[key]===id)delete selected.value[key];
 selected.value[account]=id;
}
function profile(account:string){
 const cached=profiles.value[account];
 if(cached)return Promise.resolve(cached);
 const request=pending.get(account)??readProfile(account).finally(()=>pending.delete(account));
 pending.set(account,request);
 return request;
}
async function readProfile(account:string){
 const r=await readCatalog(props.path+'/search',RosterCatalogueSearchResultSchema,controller.signal,
  post({kind:'players',query:account}));
 const card=r.items.find(item=>item.id===account&&!item.discovery);
 if(!card||controller.signal.aborted)throw Error();
 profiles.value[account]=card;
 evidence.value[account]={registry:r.registrySha256??null,
  label:(card.localPlayerId?'Локальный каталог':'OpenDota')+' · '+dateLabel(r.fetchedAt)};
 return card;
}
async function suggestProfiles(){
 const missing=players.value.filter(p=>!selected.value[p.accountId]);
 if(!missing.length)return;
 let count=0;
 for(const p of missing){
  if(controller.signal.aborted)return;
  if(mapId.value||teamId.value!==cached.value?.suggested||!result.value){
   profileStatus.value='Сверка профилей прервана при смене карты.';
   return;
  }
  profileStatus.value='Сверяем профили по ID · '+count+' из '+missing.length;
  try{await profile(p.accountId);count++;}
  catch{
   profileStatus.value='Не все профили доступны. Можно выбрать игроков вручную.';
   return;
  }
 }
 profileStatus.value='Профили сверены по ID. Совпадения ников требуют проверки.';
 if(!edited&&!mapId.value&&teamId.value===cached.value?.suggested&&result.value?.source.provider==='valve')
  selected.value=mapAssignments(players.value,props.members,profiles.value);
}
async function transfer(){
 if(!ready.value||busy.value||!result.value)return;
 const draft:Record<string,RosterCatalogueCandidate>={};
 let registry=props.registry;
 error.value='';
 try{
  for(const p of players.value){
   if(controller.signal.aborted)return;
   const id=selected.value[p.accountId]!;
   const member=props.members.find(m=>m.id===id)!;
   if(member.current?.id===p.accountId){draft[id]=member.current;continue;}
   busy.value='Проверяем профиль '+(member.name??id)+' · ID '+p.accountId;
   const card=await profile(p.accountId);
   if(!card.localPlayerId&&!card.profileSha256){
    const revision=evidence.value[p.accountId]?.registry;
    if(!revision||registry&&registry!==revision){
     error.value='Справочник изменился. Обновите заявку и повторите подбор.';return;
    }
    registry=revision;
   }
   draft[id]=card;
  }
  if(!controller.signal.aborted&&ready.value)emit('apply',draft,registry,result.value.mapId);
 }catch{error.value=busy.value+'. Профиль недоступен. Повторите проверку или выберите аккаунт вручную.';}
 finally{busy.value='';}
}
</script>
<template>
 <section ref="panel" tabindex="-1" aria-label="Подбор по карте" class="map-five">
  <p role="status">{{notice}}</p>
  <template v-if="cached">
   <label>Команда в {{cacheProvider}}
    <select v-model="teamId" :disabled="!!busy" @change="clearResult">
     <option value="">Выберите команду турнира</option>
     <option v-for="t in cached.teams" :key="t.id" :value="t.id">{{t.id===teamId&&result&&!mapId?sideName:t.name}} · ID {{t.id}}</option>
    </select>
   </label>
   <template v-if="team">
    <p>Карт команды {{options.length}} · разных пятёрок {{team.fives.size}}. Сверьте название и замены.</p>
    <div v-if="variants.length>1" class="controls">
     <button v-for="(v,i) in variants" :key="v.latest.five" type="button" :disabled="!!busy"
      :aria-pressed="!mapId&&options.some(o=>o.five===v.latest.five&&o.map.mapId===result?.mapId)"
      @click="openChoice(v.latest.map.mapId)">
      Пятёрка {{i+1}} · карт {{v.count}} · последняя {{dateLabel(v.latest.map.startedAt)}}
     </button>
    </div>
    <label>Сыгранная карта
     <select :disabled="!!busy" :value="mapId?'':result?.mapId??''" @change="pickCached">
      <option value="">Выберите карту</option>
      <option v-for="o in options" :key="o.map.mapId" :value="o.map.mapId">{{dateLabel(o.map.startedAt)}} · против {{o.against||'команды без названия'}} · {{o.map.mapId}}</option>
     </select>
    </label>
   </template>
  </template>
  <div class="controls">
   <label>ID завершённой карты в OpenDota
    <input v-model="mapId" inputmode="numeric" maxlength="19" :disabled="!!busy" @keydown.enter.prevent="lookup"/>
   </label>
   <button type="button" :disabled="!!busy||!validId" @click="lookup">Найти пятёрки</button>
   <button type="button" @click="emit('cancel')">Отменить подбор</button>
  </div>
  <p v-if="busy" role="status">{{busy}}</p>
  <p v-if="error" role="alert">{{error}}</p>
  <p v-if="result?.status==='incomplete'" role="status">Карта ещё не завершена или OpenDota пока не получила результат.</p>
  <template v-if="result?.status==='ready'">
   <template v-if="result.source.provider==='valve'">
    <p>Карта {{result.mapId}} · {{dateLabel(result.startedAt)}} · Valve от {{dateLabel(result.source.fetchedAt)}}</p>
    <p v-if="result.source.scope==='league_roster_only'" class="hint">Лига Valve {{result.source.leagueId}} · серия {{result.source.seriesId}}. Карта без привязки к этапу PandaScore.</p>
    <p class="hint">Только для сверки состава. Карта не входит в pro-статистику. Сопоставьте неизвестные аккаунты с игроками заявки вручную.</p>
   </template>
   <p v-else><a :href="'https://www.opendota.com/matches/'+result.mapId" target="_blank" rel="noopener noreferrer">Карта {{result.mapId}}</a>
    · {{dateLabel(result.startedAt)}} · OpenDota от {{dateLabel(result.source.fetchedAt)}}</p>
   <p v-if="!mapId">Сторона {{side==='radiant'?'Radiant':'Dire'}} · {{sideName}}. Сверьте состав с заявкой «{{teamName}}».</p>
   <p v-else>Выберите сторону{{teamName?' команды «'+teamName+'»':''}}. Проверьте дату и турнир по ссылке на карту.</p>
   <div v-if="mapId" class="controls">
    <button v-for="s in result.sides" :key="s.side" type="button" :disabled="!!busy||!s.players" :aria-pressed="side===s.side" @click="choose(s.side)">
     {{s.side==='radiant'?'Radiant':'Dire'}} · {{s.name||'Нет названия'}}{{s.externalTeamId?' · ID '+s.externalTeamId:''}}{{s.players?'':' · неполная пятёрка'}}
    </button>
   </div>
   <p v-if="result.sides.some(s=>!s.players)" class="hint">Для выбора стороны нужны пять разных открытых аккаунтов. При неполных данных попробуйте другую карту.</p>
   <template v-if="players.length">
    <p v-if="members.length>5">Подбор из {{members.length}} игроков заявки. В черновик попадут только пять выбранных участников.</p>
    <p v-if="absent.length" class="hint">На этой стороне нет подтверждённых ID игроков {{absent.map(m=>m.name??m.id).join(' · ')}}.</p>
    <p v-if="differs" role="alert">Нет подтверждённого ID выбранного игрока. Выберите другую карту или проверьте замены в заявке.</p>
    <p v-else class="hint">Сверьте аккаунты и героев. Подтверждённые аккаунты закреплены. Остальные совпадения — подсказки. Позиции по карте не назначаются.</p>
    <p role="status">Сопоставлено игроков {{Object.values(selected).filter(Boolean).length}} из 5</p>
    <div v-if="lastReview" class="controls">
     <p>Проверьте, кому принадлежит <a :href="'https://stratz.com/players/'+lastReview.accountId" target="_blank" rel="noopener noreferrer">{{lastReview.name}} ID {{lastReview.accountId}}</a>. На карте могла быть замена.</p>
     <button type="button" :disabled="!!busy" @click="selectMember(lastReview.accountId,lastReview.member.id)">Выбрать ID {{lastReview.accountId}} для {{lastReview.member.name||lastReview.member.id}}</button>
    </div>
    <p v-if="members.length>5&&requiredMissing.length&&!differs" role="status">Нужно включить отмеченных игроков {{requiredMissing.map(m=>m.name??m.id).join(' · ')}}.</p>
    <p v-else-if="remaining.length&&!differs&&!ready" class="hint">Остались для сверки · {{remaining.map(m=>m.name??m.id).join(' · ')}}</p>
    <p v-if="!mapId&&teamId===cached?.suggested&&profileStatus" role="status">{{profileStatus}}</p>
    <div v-for="p in players" :key="p.accountId" class="map-player" :class="{highlight:p.accountId===targetAccount}">
     <span><small v-if="p.accountId===targetAccount" class="warning">Проверяемый аккаунт<br/></small>
      <strong>{{p.name||p.persona||accountLabels[p.accountId]?.name||spellings?.find(l=>l.accountId===p.accountId)?.name||'Без ника'}}</strong>{{p.name&&p.persona&&p.persona!==p.name?' · '+p.persona:''}}
      <small v-if="spellings?.some(l=>l.accountId===p.accountId&&l.source==='profile')"><br/>Профиль OpenDota · {{spellings.find(l=>l.accountId===p.accountId&&l.source==='profile')?.name}}</small>
      <small v-else-if="spellings?.some(l=>l.accountId===p.accountId&&l.source!=='steam_alias'&&l.source!=='stratz')"><br/>Известные ники · {{spellings.filter(l=>l.accountId===p.accountId&&l.source!=='steam_alias'&&l.source!=='stratz').map(l=>l.name).join(' · ')}}</small>
      <small v-for="pro in spellings?.filter(l=>l.accountId===p.accountId&&l.source==='stratz')" :key="pro.accountId"><br/>STRATZ · {{pro.name}} · ID команды {{pro.profileTeamId||'не указан'}} · {{dateLabel(pro.observedAt)}}
       <span v-if="pro.priorAppearance"><br/>Также играл за ID {{pro.priorAppearance.teamId}} · карта {{pro.priorAppearance.mapId}} · {{dateLabel(pro.priorAppearance.startedAt)}}</span>
      </small>
      <small v-for="alias in spellings?.filter(l=>l.accountId===p.accountId&&l.source==='steam_alias')" :key="alias.name"><br/>История ников Steam · {{alias.name}} · проверено {{dateLabel(alias.observedAt)}}</small>
      <small v-for="alias in spellings?.filter(l=>l.accountId===p.accountId&&l.aliasProof)" :key="alias.aliasProof?.providerPlayerId"><br/>
       <a :href="alias.aliasProof?.source" target="_blank" rel="noopener noreferrer">{{alias.name}} · {{alias.aliasProof?.professionalName}}</a>
       · ID по {{alias.aliasProof?.valveTeamId?'Valve':'Liquipedia'}} · предыдущая карта {{alias.priorAppearance?.mapId}}
      </small>
      <small v-if="!p.name&&!p.persona&&accountLabels[p.accountId]"><br/>{{accountLabels[p.accountId]?.source}}</small>
      <br/><a :href="'https://www.opendota.com/players/'+p.accountId" target="_blank" rel="noopener noreferrer">ID {{p.accountId}}</a></span>
     <span>{{p.heroName??(p.heroId?'Герой №'+p.heroId:'Герой неизвестен')}}</span>
     <select :aria-label="'Игрок заявки для ID '+p.accountId" :value="selected[p.accountId]??''"
       :disabled="!!busy||differs||locked.some(m=>m.current?.id===p.accountId)" @change="assign(p.accountId,$event)">
      <option value="">Выберите игрока</option>
      <option v-for="m in members" :key="m.id" :disabled="m.conflict||m.locked&&m.current?.id!==p.accountId" :value="m.id">{{m.name??m.id}}</option>
     </select>
    </div>
    <button type="button" :disabled="!!busy||!ready" @click="transfer">Перенести в черновик</button>
    <p class="hint">Подбор не меняет источник истории. Чтобы сохранить состав, подтвердите его в форме.</p>
   </template>
  </template>
 </section>
</template>
<style scoped>
.map-five{display:grid;gap:var(--space-3);border:1px solid var(--color-border);padding:var(--space-3);margin-block:var(--space-3)}
.map-five p{margin:0}
.controls{display:flex;flex-wrap:wrap;gap:var(--space-2);align-items:end}
.map-player{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(12rem,100%),1fr));align-items:center;gap:var(--space-2);overflow-wrap:anywhere;border-top:1px solid var(--color-border);padding-top:var(--space-2)}
select{min-width:0;max-width:100%}
.highlight{border-inline-start:3px solid var(--color-warning,currentColor);padding-inline-start:var(--space-2)}
button[aria-pressed=true]{outline:2px solid var(--color-text,white);outline-offset:2px}
</style>
