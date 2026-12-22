<script setup lang="ts">
import {computed,onBeforeUnmount,ref,watch} from 'vue';
import {CatalogIdSchema,RosterCatalogueSearchResultSchema,TournamentMapOrganizationsSchema,
 type RosterCatalogueCandidate,type TournamentMapOrganizations} from '@dota/contracts';
import {ownerAuth} from '../auth';
import {dateLabel,readCatalog} from '../catalog';
import {completeAssignments,mapAssignments,type MapMember} from '../tournament-map-five';

const props=defineProps<{path:string;members:MapMember[];registry:string|null;teamName:string|null}>();
const emit=defineEmits<{cancel:[];apply:[accounts:Record<string,RosterCatalogueCandidate>,registry:string|null,mapId:string]}>();
const mapId=ref(''),result=ref<TournamentMapOrganizations|null>(null);
const side=ref<'radiant'|'dire'>();
const selected=ref<Record<string,string>>({});
const busy=ref(''),error=ref('');
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
const validId=computed(()=>CatalogIdSchema.safeParse(mapId.value.trim()).success);
const players=computed(()=>result.value?.sides.find(s=>s.side===side.value)?.players??[]);
const locked=computed(()=>props.members.filter(m=>m.locked));
const differs=computed(()=>locked.value.some(m=>!players.value.some(p=>p.accountId===m.current?.id)));
const ready=computed(()=>completeAssignments(players.value,props.members,selected.value));
const post=(body:object)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
watch(mapId,()=>{result.value=null;side.value=undefined;error.value='';});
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
 selected.value=mapAssignments(players.value,props.members);
}
function assign(account:string,event:Event){
 const id=(event.target as HTMLSelectElement).value;
 for(const key of Object.keys(selected.value))if(selected.value[key]===id)delete selected.value[key];
 selected.value[account]=id;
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
   const r=await readCatalog(props.path+'/search',RosterCatalogueSearchResultSchema,controller.signal,
    post({kind:'players',query:p.accountId}));
   const card=r.items.find(item=>item.id===p.accountId&&!item.discovery);
   if(!card)throw Error();
   if(!card.localPlayerId&&!card.profileSha256){
    if(!r.registrySha256||registry&&registry!==r.registrySha256){
     error.value='Справочник изменился. Обновите заявку и повторите подбор.';return;
    }
    registry=r.registrySha256;
   }
   draft[id]=card;
  }
  if(!controller.signal.aborted&&ready.value)emit('apply',draft,registry,result.value.mapId);
 }catch{error.value=busy.value+'. Профиль недоступен. Повторите проверку или выберите аккаунт вручную.';}
 finally{busy.value='';}
}
</script>
<template>
 <section aria-label="Подбор по карте" class="map-five">
  <div class="controls">
   <label>ID завершённой карты
    <input v-model="mapId" autofocus inputmode="numeric" maxlength="19" :disabled="!!busy" @keydown.enter.prevent="lookup"/>
   </label>
   <button type="button" :disabled="!!busy||!validId" @click="lookup">Найти пятёрки</button>
   <button type="button" @click="emit('cancel')">Отменить подбор</button>
  </div>
  <p v-if="busy" role="status">{{busy}}</p>
  <p v-if="error" role="alert">{{error}}</p>
  <p v-if="result?.status==='incomplete'" role="status">Карта ещё не завершена или OpenDota пока не получила результат.</p>
  <template v-if="result?.status==='ready'">
   <p><a :href="'https://www.opendota.com/matches/'+result.mapId" target="_blank" rel="noopener noreferrer">Карта {{result.mapId}}</a>
    · {{dateLabel(result.startedAt)}} · OpenDota от {{dateLabel(result.source.fetchedAt)}}</p>
   <p>Выберите сторону{{teamName?' команды «'+teamName+'»':''}}. Проверьте дату и турнир по ссылке на карту.</p>
   <div class="controls">
    <button v-for="s in result.sides" :key="s.side" type="button" :disabled="!!busy||!s.players" :aria-pressed="side===s.side" @click="choose(s.side)">
     {{s.side==='radiant'?'Radiant':'Dire'}} · {{s.name||'Нет названия'}}{{s.externalTeamId?' · ID '+s.externalTeamId:''}}{{s.players?'':' · неполная пятёрка'}}
    </button>
   </div>
   <p v-if="result.sides.some(s=>!s.players)" class="hint">Для выбора стороны нужны пять разных открытых аккаунтов. При неполных данных попробуйте другую карту.</p>
   <template v-if="players.length">
    <p v-if="differs" role="alert">На этой стороне нет всех подтверждённых аккаунтов. Проверьте замены в заявке или выберите другую карту.</p>
    <p v-else class="hint">Сверьте ники и героев. Подтверждённые аккаунты закреплены. Позиции по карте не назначаются.</p>
    <p role="status">Сопоставлено игроков {{Object.values(selected).filter(Boolean).length}} из 5</p>
    <div v-for="p in players" :key="p.accountId" class="map-player">
     <span><strong>{{p.name||p.persona||'Без ника'}}</strong>{{p.name&&p.persona&&p.persona!==p.name?' · '+p.persona:''}}
      <br/><a :href="'https://www.opendota.com/players/'+p.accountId" target="_blank" rel="noopener noreferrer">ID {{p.accountId}}</a></span>
     <span>{{p.heroName??(p.heroId?'Герой №'+p.heroId:'Герой неизвестен')}}</span>
     <select :aria-label="'Игрок заявки для ID '+p.accountId" :value="selected[p.accountId]??''"
       :disabled="!!busy||differs||locked.some(m=>m.current?.id===p.accountId)" @change="assign(p.accountId,$event)">
      <option value="">Выберите игрока</option>
      <option v-for="m in members" :key="m.id" :disabled="m.locked&&m.current?.id!==p.accountId" :value="m.id">{{m.name??m.id}}</option>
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
select{min-width:0}
button[aria-pressed=true]{outline:2px solid var(--color-text,white);outline-offset:2px}
</style>
