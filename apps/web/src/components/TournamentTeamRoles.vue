<script setup lang="ts">
import {computed,ref} from 'vue';
import type {RosterCatalogueBinding} from '@dota/contracts';
import OwnerLineupTemplate from './OwnerLineupTemplate.vue';
import {templateLineup} from '../owner-lineup-template';
import {roleName,type RoleMember} from '../role-suggestions';

const props=defineProps<{binding:RosterCatalogueBinding;tournamentId:string;sharedRevision?:number}>();
const reviewedRevision=props.sharedRevision;
const general=ref(false);
const emit=defineEmits<{saved:[general:boolean]}>();
const template=ref<InstanceType<typeof OwnerLineupTemplate>|null>(null);
const rows=ref<RoleMember[]>(props.binding.players.map(p=>({playerId:p.playerId,rolePos:0,isStandin:false})));
const edited=ref(false),saving=ref(false);
const complete=computed(()=>!!templateLineup(rows.value));

function change(index:number,event:Event){
 const next=Number((event.target as HTMLSelectElement).value),player=rows.value[index]!;
 if(next){
  const previous=rows.value.find(p=>p!==player&&p.rolePos===next);
  if(previous)previous.rolePos=player.rolePos;
 }
 player.rolePos=next;
 edited.value=true;
}

async function save(){
 if(saving.value||!template.value?.ready||!complete.value)return;
 saving.value=true;
 try{await template.value.saveReviewed();emit('saved',general.value);}
 catch{/* The template presents the save error and recovery action. */}
 finally{saving.value=false;}
}
</script>

<template>
 <form :aria-label="`Роли — ${binding.teamName}`" @submit.prevent="save">
  <fieldset :disabled="saving">
   <legend>Роли пятёрки</legend>
   <label v-if="reviewedRevision!==undefined" class="general"><input type="checkbox" v-model="general" @change="edited=complete||edited">Сохранить роли на VPS для будущих турниров</label>
   <p v-if="general" class="hint">Для текущего турнира сохранят приоритет роли, назначенные отдельно в его заявке.</p>
   <label v-for="(p,index) in binding.players" :key="p.playerId">
    {{p.name}}
    <select :value="rows[index]?.rolePos" @change="change(index,$event)">
     <option :value="0">Выберите роль</option>
     <option v-for="role in 5" :key="role" :value="role">{{roleName(role)}}</option>
    </select>
   </label>
  </fieldset>
  <OwnerLineupTemplate :key="String(general)" ref="template" :team-id="binding.teamId" :lineup="rows" :reviewed-revision="general?reviewedRevision:undefined"
   :scope="general?undefined:{tournamentId,providerTeamId:binding.providerTeamId,bindingRevision:binding.revision}" :preserve-manual="edited||saving" @apply="rows=$event" />
  <button type="submit" :disabled="!complete||!template?.ready||saving">{{saving?'Сохраняем роли…':'Сохранить роли'}}</button>
 </form>
</template>

<style scoped>
label.general{display:flex;max-width:none}
form{margin-block:var(--space-3)}fieldset{border:0;padding:0;margin:0}legend{font-weight:600}
label{display:grid;grid-template-columns:minmax(6rem,10rem) minmax(9rem,12rem);align-items:center;gap:var(--space-2);max-width:100%;overflow-wrap:anywhere}
</style>
