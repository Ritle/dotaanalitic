<script setup lang="ts">
import {computed,onBeforeUnmount,ref,watch} from 'vue';
import {CatalogIdSchema,TournamentHistoryOrganizationSchema,ResetTournamentOrganizationResponseSchema,TournamentMapOrganizationsSchema,
 type TournamentTeamPreparation,type RosterCatalogueCandidate,type TournamentMapOrganizations} from '@dota/contracts';
import {ownerAuth} from '../auth';
import {dateLabel,readCatalog} from '../catalog';
import RosterCataloguePicker from './RosterCataloguePicker.vue';

type Organization=NonNullable<TournamentTeamPreparation['historyOrganization']>;
const props=defineProps<{organization:Organization|undefined;path:string;rosterSha256:string;teamName:string;openRequest:number}>();
const emit=defineEmits<{confirmed:[organization:Organization];reset:[]}>();
const saving=ref(false),error=ref('');
const details=ref<HTMLDetailsElement|null>(null);
watch(()=>props.openRequest,request=>{
 if(!request||!details.value)return;
 details.value.open=true;
 details.value.querySelector('summary')?.focus({preventScroll:true});
 details.value.scrollIntoView({block:'center'});
},{flush:'post'});
const mode=ref<'team'|'map'>('team');
const selected=ref<RosterCatalogueCandidate|null>(null);
const mapId=ref(''),mapResult=ref<TournamentMapOrganizations|null>(null);
const mapBusy=ref(false),mapError=ref('');
const validMapId=computed(()=>CatalogIdSchema.safeParse(mapId.value.trim()).success);
let pendingSelection:{externalTeamId:string;requestId:string}|undefined;
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
watch(mode,()=>{selected.value=null;error.value='';});
watch(mapId,()=>{mapResult.value=null;selected.value=null;mapError.value='';});
const post=(body:object)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
async function lookupMap(){
 if(!validMapId.value||mapBusy.value||saving.value)return;
 mapBusy.value=true;
 mapResult.value=null;
 selected.value=null;
 mapError.value='';
 error.value='';
 try{
  const id=mapId.value.trim();
  const result=await readCatalog(props.path+'/map-organizations',TournamentMapOrganizationsSchema,controller.signal,post({mapId:id}));
  if(result.mapId!==id)throw new Error('Получены сведения о другой карте.');
  if(!controller.signal.aborted)mapResult.value=result;
 }catch{
  if(!controller.signal.aborted)mapError.value='Не удалось проверить карту в OpenDota. Проверьте ID или повторите поиск позже.';
 }finally{mapBusy.value=false;}
}
function chooseMapTeam(externalTeamId:string,name:string|null){
 selected.value={id:externalTeamId,name:name??'Команда ID '+externalTeamId,teamId:null,teamName:null};
}
async function save(action:'suggested'|'manual'|'reset'){
 if(saving.value)return;
 saving.value=true;error.value='';
 const organization=props.organization;
 try{
  if(action==='reset'&&organization?.status==='confirmed'){
   await readCatalog(props.path+'/reset-organization',ResetTournamentOrganizationResponseSchema,controller.signal,post({decisionId:organization.decisionId}));
   if(!controller.signal.aborted)emit('reset');
   return;
  }
  const externalTeamId=action==='manual'?selected.value?.id:organization?.externalTeamId;
  if(!externalTeamId)return;
  const body={externalTeamId,rosterSha256:props.rosterSha256,confirmedByOwner:true};
  if(action==='manual'&&pendingSelection?.externalTeamId!==externalTeamId){
   pendingSelection={externalTeamId,requestId:crypto.randomUUID()};
  }
  const result=await readCatalog(props.path+(action==='manual'?'/select-organization':'/confirm-organization'),
   TournamentHistoryOrganizationSchema,controller.signal,post(action==='manual'?{...body,requestId:pendingSelection!.requestId}:body));
  if(!controller.signal.aborted)emit('confirmed',result);
 }catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось сохранить организацию.';}
 finally{saving.value=false;}
}
</script>
<template>
 <div>
  <p v-if="organization">История OpenDota · <a :href="'https://www.opendota.com/teams/'+organization.externalTeamId" target="_blank" rel="noopener noreferrer">{{organization.name}}</a></p>
  <template v-if="organization?.status==='suggested'">
   <p>За эту команду вместе играли минимум трое участников заявки. <a :href="'https://www.opendota.com/matches/'+organization.matchIds[0]" target="_blank" rel="noopener noreferrer">Проверить по карте</a></p>
   <button type="button" :disabled="saving" @click="save('suggested')">Подтвердить организацию</button>
  </template>
  <template v-if="organization?.status==='confirmed'">
   <p>{{'basis' in organization?'Выбрано вручную по профилю OpenDota.':'Организация подтверждена для следующих турниров.'}}</p>
   <details ref="details">
    <summary>Неверная организация?</summary>
    <p>Связь будет снята для всех турниров этой команды. Сервис заново проверит источники истории.</p>
    <button type="button" :disabled="saving" @click="save('reset')">Отменить привязку</button>
   </details>
  </template>
  <details v-else ref="details">
   <summary>Выбрать организацию вручную</summary>
   <fieldset :disabled="saving||mapBusy">
    <legend>Источник истории</legend>
    <label>Способ поиска
     <select v-model="mode">
      <option value="team">По названию или ID команды</option>
      <option value="map">По ID карты</option>
     </select>
    </label>
    <RosterCataloguePicker v-if="mode==='team'" v-model="selected" :catalogue-path="path" kind="teams" label="Название или ID OpenDota" :initial-query="teamName"/>
    <template v-else>
     <label>ID завершённой карты Dota
      <input v-model="mapId" inputmode="numeric" maxlength="19" @keydown.enter.prevent="lookupMap">
     </label>
     <button type="button" :disabled="!validMapId" @click="lookupMap">Найти команды на карте</button>
     <p v-if="mapBusy" role="status">Проверяем карту в OpenDota…</p>
     <p v-if="mapError" role="alert">{{mapError}}</p>
     <p v-if="mapResult?.status==='incomplete'" role="status">OpenDota пока не вернула данные завершённой карты.</p>
     <template v-if="mapResult?.status==='ready'">
      <p><a :href="'https://www.opendota.com/matches/'+mapResult.mapId" target="_blank" rel="noopener noreferrer">Карта {{mapResult.mapId}}</a> · {{dateLabel(mapResult.startedAt)}}</p>
      <ul>
       <li v-for="side in mapResult.sides" :key="side.side">
        <button v-if="side.externalTeamId" type="button" :aria-pressed="selected?.id===side.externalTeamId"
         @click="chooseMapTeam(side.externalTeamId,side.name)">
         {{side.side==='radiant'?'Radiant':'Dire'}} · {{side.name?side.name+' · ':''}}ID {{side.externalTeamId}}
        </button>
        <span v-else>{{side.side==='radiant'?'Radiant':'Dire'}} · {{side.name?side.name+' · ':''}}ID команды отсутствует</span>
       </li>
      </ul>
      <p>Выберите сторону, за которую играла {{teamName}}.</p>
     </template>
    </template>
    <template v-if="selected">
     <p><a :href="'https://www.opendota.com/teams/'+selected.id" target="_blank" rel="noopener noreferrer">Проверить профиль OpenDota · ID {{selected.id}}</a></p>
     <button type="button" @click="save('manual')">Сохранить источник истории</button>
    </template>
   </fieldset>
  </details>
  <p v-if="saving" role="status">Сохраняем решение…</p>
  <p v-if="error" role="alert">{{error}}</p>
 </div>
</template>
<style scoped>
label{display:block;margin-block:var(--space-2)}
input,select{display:block;max-width:100%}
li{margin-block:var(--space-2)}
li button{max-width:100%;white-space:normal}
button[aria-pressed="true"]{outline:2px solid var(--color-accent);outline-offset:2px}
</style>
