<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from 'vue';
import {ReviewedOrganizationStagesSchema} from '@dota/contracts';
import {dateLabel,readCatalog} from '../catalog';

const stages=ref<ReturnType<typeof ReviewedOrganizationStagesSchema.parse>>();
const selected=ref(''),loading=ref(false),error=ref('');
const current=computed(()=>stages.value?.find(stage=>stage.id===selected.value));
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
async function load(){
 if(loading.value||stages.value)return;
 loading.value=true;error.value='';
 try{
  stages.value=await readCatalog('upcoming/reviewed-organization-stages',ReviewedOrganizationStagesSchema,controller.signal);
  selected.value=stages.value[0]?.id??'';
 }catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось загрузить этапы.';}
 finally{loading.value=false;}
}
</script>
<template>
 <details @toggle="($event.target as HTMLDetailsElement).open && load()">
  <summary>Проверенные игровые ID по турнирам</summary>
  <p v-if="loading" role="status">Загружаем этапы…</p>
  <p v-else-if="error" role="alert">{{error}} <button @click="load">Повторить</button></p>
  <p v-else-if="stages?.length===0">Проверенных этапов пока нет.</p>
  <template v-else-if="stages?.length">
   <label>Этап со сверенными картами
    <select v-model="selected"><option v-for="stage in stages" :value="stage.id" :key="stage.id">{{stage.label}}</option></select>
   </label>
   <table v-if="current">
    <caption>Лига {{current.leagueId}} · проверено {{dateLabel(current.reviewedAt)}} · команд {{current.teams.length}}</caption>
    <thead><tr><th>Команда</th><th>ID OpenDota</th><th>Проверенные карты</th></tr></thead>
    <tbody><tr v-for="team in current.teams" :key="team.providerTeamId"><th scope="row">{{team.name}}</th>
     <td><a :href="'https://www.opendota.com/teams/'+team.externalTeamId" target="_blank" rel="noopener noreferrer">{{team.externalTeamId}}</a></td>
     <td><template v-for="(id,index) in team.matchIds" :key="id">{{index?' · ':''}}<a :href="'https://www.opendota.com/matches/'+id" target="_blank" rel="noopener noreferrer">{{id}}</a></template></td>
    </tr></tbody>
   </table>
  </template>
 </details>
</template>
