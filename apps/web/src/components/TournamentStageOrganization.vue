<script setup lang="ts">
import {onBeforeUnmount,ref} from 'vue';
import {ResetTournamentOrganizationResponseSchema,StageHistoryOrganizationSchema,type StageHistoryOrganization} from '@dota/contracts';
import {ownerAuth} from '../auth';
import {dateLabel,readCatalog} from '../catalog';

const props=defineProps<{organization:StageHistoryOrganization;path:string;rosterSha256:string;editable:boolean}>();
const emit=defineEmits<{changed:[organization:StageHistoryOrganization]}>();
const busy=ref(false),error=ref('');
const controller=new AbortController();
let requestId=crypto.randomUUID();
onBeforeUnmount(()=>controller.abort());

async function change(){
 if(busy.value||!props.editable)return;
 busy.value=true;
 error.value='';
 const {decision,externalTeamId,evidenceSha256}=props.organization;
 const body=decision?{decisionId:decision.decisionId}:{externalTeamId,evidenceSha256,rosterSha256:props.rosterSha256,requestId,confirmedByOwner:true};
 const options={method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)};
 try{
  let updated:StageHistoryOrganization;
  if(decision){
   await readCatalog(props.path+'/reset-stage-organization',ResetTournamentOrganizationResponseSchema,controller.signal,options);
   updated={...props.organization,decision:null};
  }else{
   updated=await readCatalog(props.path+'/apply-stage-organization',StageHistoryOrganizationSchema,controller.signal,options);
  }
  if(!controller.signal.aborted){
   requestId=crypto.randomUUID();
   emit('changed',updated);
  }
 }catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось сохранить выбор для этапа.';}
 finally{busy.value=false;}
}
</script>
<template>
 <section aria-label="Игровая организация этапа">
  <h3>Игровой ID на этом этапе</h3>
  <p><a :href="'https://www.opendota.com/teams/'+organization.externalTeamId" target="_blank" rel="noopener noreferrer">{{organization.name}} · {{organization.externalTeamId}}</a></p>
  <p>Проверено {{dateLabel(organization.reviewedAt)}} по картам лиги {{organization.leagueId}}.
   <template v-for="(id,index) in organization.matchIds" :key="id">
    {{index?' · ':''}}<a :href="'https://www.opendota.com/matches/'+id" target="_blank" rel="noopener noreferrer">Карта {{id}}</a>
   </template>
  </p>
  <p v-if="organization.decision" role="status">История и сравнение команд на этом этапе используют этот ID.</p>
  <button v-if="editable" type="button" :disabled="busy" @click="change">
   {{organization.decision?'Отменить привязку этапа':'Применить только к этому этапу'}}
  </button>
  <p v-if="error" role="alert">{{error}}</p>
 </section>
</template>
