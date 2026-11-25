<script setup lang="ts">
import {onBeforeUnmount,ref} from 'vue';
import {TournamentHistoryOrganizationSchema,ResetTournamentOrganizationResponseSchema,type TournamentTeamPreparation,type RosterCatalogueCandidate} from '@dota/contracts';
import {ownerAuth} from '../auth';
import {readCatalog} from '../catalog';
import RosterCataloguePicker from './RosterCataloguePicker.vue';

type Organization=NonNullable<TournamentTeamPreparation['historyOrganization']>;
const props=defineProps<{organization:Organization|undefined;path:string;rosterSha256:string;teamName:string}>();
const emit=defineEmits<{confirmed:[organization:Organization];reset:[]}>();
const saving=ref(false),error=ref('');
const selected=ref<RosterCatalogueCandidate|null>(null);
let pendingSelection:{externalTeamId:string;requestId:string}|undefined;
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
async function save(action:'suggested'|'manual'|'reset'){
 if(saving.value)return;
 saving.value=true;error.value='';
 const organization=props.organization;
 const post=(body:object)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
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
   <details>
    <summary>Неверная организация?</summary>
    <p>Связь будет снята для всех турниров этой команды. Сервис заново проверит источники истории.</p>
    <button type="button" :disabled="saving" @click="save('reset')">Отменить привязку</button>
   </details>
  </template>
  <details v-else>
   <summary>Выбрать организацию вручную</summary>
   <fieldset :disabled="saving">
    <legend>Источник истории</legend>
    <RosterCataloguePicker v-model="selected" :catalogue-path="path" kind="teams" label="Название или ID OpenDota" :initial-query="teamName"/>
    <template v-if="selected">
     <a :href="'https://www.opendota.com/teams/'+selected.id" target="_blank" rel="noopener noreferrer">Проверить профиль OpenDota</a>
     <button type="button" @click="save('manual')">Сохранить источник истории</button>
    </template>
   </fieldset>
  </details>
  <p v-if="saving" role="status">Сохраняем решение…</p>
  <p v-if="error" role="alert">{{error}}</p>
 </div>
</template>
