<script setup lang="ts">
import {onBeforeUnmount,ref} from 'vue';
import {TournamentHistoryOrganizationSchema,type TournamentTeamPreparation} from '@dota/contracts';
import {ownerAuth} from '../auth';
import {readCatalog} from '../catalog';

type Organization=NonNullable<TournamentTeamPreparation['historyOrganization']>;
const props=defineProps<{organization:Organization;path:string;rosterSha256:string}>();
const emit=defineEmits<{confirmed:[organization:Organization]}>();
const saving=ref(false),error=ref('');
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
async function confirm(){
 if(saving.value||props.organization.status!=='suggested')return;
 saving.value=true;error.value='';
 try{
  const result=await readCatalog(props.path+'/confirm-organization',TournamentHistoryOrganizationSchema,controller.signal,{
   method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},
   body:JSON.stringify({externalTeamId:props.organization.externalTeamId,rosterSha256:props.rosterSha256,confirmedByOwner:true})
  });
  if(!controller.signal.aborted)emit('confirmed',result);
 }catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось сохранить организацию.';}
 finally{saving.value=false;}
}
</script>
<template>
 <div>
  <p>История OpenDota · <a :href="'https://www.opendota.com/teams/'+organization.externalTeamId" target="_blank" rel="noopener noreferrer">{{organization.name}}</a></p>
  <template v-if="organization.status==='suggested'">
   <p>За эту команду вместе играли минимум трое участников заявки. <a :href="'https://www.opendota.com/matches/'+organization.matchIds[0]" target="_blank" rel="noopener noreferrer">Проверить по карте</a></p>
   <button type="button" :disabled="saving" @click="confirm">{{saving?'Сохраняем…':'Подтвердить организацию'}}</button>
  </template>
  <p v-else role="status">Организация подтверждена для следующих турниров.</p>
  <p v-if="error" role="alert">{{error}}</p>
 </div>
</template>
