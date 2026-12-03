<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from 'vue';
import {ReviewedOrganizationStagesSchema,ResetTournamentOrganizationResponseSchema,StageHistoryOrganizationSchema} from '@dota/contracts';
import {accountAccess,ownerAuth} from '../auth';
import {CatalogRequestError,dateLabel,readCatalog} from '../catalog';

const stages=ref<ReturnType<typeof ReviewedOrganizationStagesSchema.parse>>();
const selected=ref(''),loading=ref(false),error=ref('');
const current=computed(()=>stages.value?.find(stage=>stage.id===selected.value));
type Team=ReturnType<typeof ReviewedOrganizationStagesSchema.parse>[number]['teams'][number];
const canApply=computed(()=>accountAccess.value?.canManageLineups&&current.value?.teams.some(t=>t.archive));
const pending=ref(false),actionError=ref('');
const requestIds=new Map<string,string>();
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
async function load(force=false){
 if(loading.value||(stages.value&&!force))return;
 loading.value=true;error.value='';
 try{
  stages.value=await readCatalog('upcoming/reviewed-organization-stages',ReviewedOrganizationStagesSchema,controller.signal);
  if(!stages.value.some(s=>s.id===selected.value))selected.value=stages.value[0]?.id??'';
 }catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось загрузить этапы.';}
 finally{loading.value=false;}
}
async function change(team:Team){
 const archive=team.archive;
 if(!archive||!canApply.value||pending.value)return;
 const key=selected.value+'/'+team.providerTeamId;
 const path='upcoming/tournaments/'+selected.value+'/teams/'+team.providerTeamId+'/catalogue/';
 pending.value=true;actionError.value='';
 try{
  const headers={'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''};
  if(archive.decisionId){
   await readCatalog(path+'reset-stage-organization',ResetTournamentOrganizationResponseSchema,controller.signal,
    {method:'POST',headers,body:JSON.stringify({decisionId:archive.decisionId})});
   archive.decisionId=null;
  }else{
   const requestId=requestIds.get(key)??crypto.randomUUID();
   requestIds.set(key,requestId);
   const saved=await readCatalog(path+'apply-archived-organization',StageHistoryOrganizationSchema,controller.signal,
    {method:'POST',headers,body:JSON.stringify({externalTeamId:team.externalTeamId,evidenceSha256:archive.evidenceSha256,requestId,confirmedByOwner:true})});
   archive.decisionId=saved.decision!.decisionId;
  }
  requestIds.delete(key);
 }catch(e){
  if(!controller.signal.aborted){
   actionError.value=e instanceof Error?e.message:'Не удалось сохранить выбор для этапа.';
   await load(true);
   if(e instanceof CatalogRequestError&&e.status===409||current.value?.teams.find(t=>t.providerTeamId===team.providerTeamId)?.archive?.decisionId)requestIds.delete(key);
  }
 }finally{pending.value=false;}
}
</script>
<template>
 <details @toggle="($event.target as HTMLDetailsElement).open && load()">
  <summary>Проверенные игровые ID по турнирам</summary>
  <p v-if="loading" role="status">Загружаем этапы…</p>
  <p v-else-if="error" role="alert">{{error}} <button @click="load(true)">Повторить</button></p>
  <p v-else-if="stages?.length===0">Проверенных этапов пока нет.</p>
  <template v-else-if="stages?.length">
   <label>Этап со сверенными картами
    <select v-model="selected" :disabled="pending" @change="actionError=''"><option v-for="stage in stages" :value="stage.id" :key="stage.id">{{stage.label}}</option></select>
   </label>
   <table v-if="current">
    <caption>Лига {{current.leagueId}} · проверено {{dateLabel(current.reviewedAt)}} · команд {{current.teams.length}}</caption>
    <thead><tr><th>Команда</th><th>ID OpenDota</th><th>Проверенные карты</th><th v-if="canApply">Привязка на этапе</th></tr></thead>
    <tbody><tr v-for="team in current.teams" :key="team.providerTeamId"><th scope="row">{{team.name}}</th>
     <td><a :href="'https://www.opendota.com/teams/'+team.externalTeamId" target="_blank" rel="noopener noreferrer">{{team.externalTeamId}}</a></td>
     <td><template v-for="(id,index) in team.matchIds" :key="id">{{index?' · ':''}}<a :href="'https://www.opendota.com/matches/'+id" target="_blank" rel="noopener noreferrer">{{id}}</a></template></td>
     <td v-if="canApply"><template v-if="team.archive">
      <span v-if="team.archive.decisionId" role="status">Применено</span>
      <button type="button" :disabled="pending" @click="change(team)">{{team.archive.decisionId?'Отменить привязку этапа':'Применить только к этому этапу'}}</button>
     </template></td>
    </tr></tbody>
   </table>
   <p v-if="actionError" role="alert">{{actionError}}</p>
  </template>
 </details>
</template>
