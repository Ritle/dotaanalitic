<script setup lang="ts">
import {computed,ref,onBeforeUnmount,onMounted} from 'vue';
import {RosterCatalogueBindingSchema,type RosterCatalogueCandidate,type TournamentTeamPreparation} from '@dota/contracts';
import RosterCataloguePicker from './RosterCataloguePicker.vue';
import {ownerAuth} from '../auth';
import {readCatalog,CatalogRequestError} from '../catalog';

const props=defineProps<{team:Omit<TournamentTeamPreparation,'roleReadiness'>;path:string;name:string|null}>();
const emit=defineEmits<{saved:[];reload:[]}>();
const players=props.team.players;
const saved=props.team.binding?.usable?props.team.binding:null;
const editor=ref<HTMLFieldSetElement|null>(null);
onMounted(()=>{if(saved)editor.value?.focus();});
const savedAccounts=new Map(saved?.players.map(p=>[p.providerPlayerId,p.accountId]));
const selected=ref(saved?[...savedAccounts.keys()]:players.filter(p=>players.length===5||props.team.binding?.players.some(b=>b.providerPlayerId===p.providerPlayerId)).map(p=>p.providerPlayerId));
const accounts=ref<Record<string,RosterCatalogueCandidate|null>>(Object.fromEntries(players.map(p=>[p.providerPlayerId,
 (p.status==='suggested'||p.status==='linked')&&p.candidates.length===1&&!p.candidates[0]?.discovery?p.candidates[0]!:null])));
const attention=new Set(props.team.historyComparison?.registration.filter(p=>p.status!=='played').map(p=>p.providerPlayerId));
const canHideLinked=!!saved&&attention.size>0||!saved&&players.length===5;
const registry=ref(props.team.registrySha256),showLinked=ref(false),saving=ref(false),error=ref(''),conflict=ref(false);
function showPlayer(p:typeof players[number]){
 if(!canHideLinked||showLinked.value||p.status!=='linked')return true;
 return !!saved&&(attention.has(p.providerPlayerId)||!savedAccounts.has(p.providerPlayerId)||
  !selected.value.includes(p.providerPlayerId)||accounts.value[p.providerPlayerId]?.id!==savedAccounts.get(p.providerPlayerId));
}
function mapOptions(playerId:string){
 const taken=new Set(selected.value.filter(id=>id!==playerId).map(id=>accounts.value[id]?.id));
 return props.team.recentAccounts?.filter(row=>!taken.has(row.account.id))??[];
}
const organisation=ref<RosterCatalogueCandidate|null>(null);
const sourceTeam=props.team.binding?.source.team;
const pairs=computed(()=>players.filter(p=>selected.value.includes(p.providerPlayerId)).flatMap(p=>{
 const account=accounts.value[p.providerPlayerId];
 return account?[{providerPlayerId:p.providerPlayerId,accountId:account.id,localPlayerId:account.localPlayerId,profileSha256:account.profileSha256,linkToken:p.linkToken}]:[];
}));
const valid=computed(()=>selected.value.length===5&&pairs.value.length===5&&new Set(pairs.value.map(p=>p.accountId)).size===5&&!!(props.name||sourceTeam||organisation.value));
const changed=computed(()=>!saved||pairs.value.length!==savedAccounts.size||pairs.value.some(p=>savedAccounts.get(p.providerPlayerId)!==p.accountId));
const statuses={linked:'Аккаунт подтверждён',suggested:'Проверьте предложенный аккаунт',ambiguous:'Выберите один из найденных аккаунтов',not_found:'Укажите профиль игрока',source_unavailable:'Нужен поиск профиля',conflict:'Проверьте конфликт привязки'};
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
let lastBody='',requestId='';
function observe(sha:string|null){if(sha&&registry.value&&sha!==registry.value){error.value='Каталог обновился. Перечитайте заявку.';conflict.value=true;}if(sha)registry.value=sha;}
async function save(){
 if(!valid.value||!changed.value||saving.value||conflict.value)return;
 const registryNeeded=pairs.value.some(p=>!p.localPlayerId&&!p.profileSha256);
 const body=JSON.stringify({providerTeamId:props.team.providerTeamId,teamId:sourceTeam?.externalTeamId??organisation.value?.id??props.team.providerTeamId,
  teamProvider:sourceTeam?.provider??(organisation.value?'opendota':'pandascore'),expectedRevision:props.team.revision,sharedRevision:props.team.sharedRevision,rosterSha256:props.team.rosterSha256,
  registrySha256:registryNeeded?registry.value:null,players:pairs.value,confirmedByOwner:true});
 if(lastBody!==body){lastBody=body;requestId=crypto.randomUUID();}
 saving.value=true;error.value='';
 try{await readCatalog(props.path+'/apply',RosterCatalogueBindingSchema,controller.signal,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify({...JSON.parse(body),requestId})});emit('saved');}
 catch(e){error.value=e instanceof Error?e.message:'Не удалось сохранить пятёрку.';conflict.value=e instanceof CatalogRequestError&&e.status===409;}
 finally{saving.value=false;}
}
</script>
<template>
 <fieldset ref="editor" tabindex="-1" :disabled="saving||conflict">
  <legend>{{saved?'Редактирование сохранённой пятёрки':'Проверка заявки'}}</legend>
  <p v-if="team.recentAccounts?.[0]?.sharedRoster" class="hint">
   Подсказки из карт «{{team.recentAccounts[0].teamName}}» в OpenDota. Минимум на двух картах за эту команду вместе играли трое или больше подтверждённых участников заявки.
   <a :href="'https://www.opendota.com/matches/'+team.recentAccounts[0].matchId" target="_blank" rel="noopener noreferrer">Последняя карта</a>
  </p>
  <p v-if="players.length>5">В заявке есть запасные. Выберите пять участников.</p>
  <RosterCataloguePicker v-if="!name&&!sourceTeam" v-model="organisation" :catalogue-path="path" label="Организация OpenDota" kind="teams" initial-query=""/>
  <label v-if="canHideLinked&&players.some(p=>p.status==='linked')"><input v-model="showLinked" type="checkbox"/> Показать подтверждённые аккаунты</label>
  <div v-for="p in players" :key="p.providerPlayerId" v-show="showPlayer(p)">
   <label><input v-model="selected" type="checkbox" :value="p.providerPlayerId"/> {{p.name??p.providerPlayerId}}</label>
   <span> · {{statuses[p.status]}}</span>
   <details v-if="selected.includes(p.providerPlayerId)&&p.status!=='linked'&&mapOptions(p.providerPlayerId).length" :open="!accounts[p.providerPlayerId]">
    <summary>Аккаунты из недавних pro-карт</summary>
    <p class="hint">До 10 последних локальных карт команды за 45 дней. Выберите аккаунт, если узнаёте игрока.</p>
    <ul><li v-for="hint in mapOptions(p.providerPlayerId)" :key="hint.account.id">
     <button type="button" :aria-pressed="accounts[p.providerPlayerId]?.id===hint.account.id" @click="accounts[p.providerPlayerId]=hint.account">{{hint.account.name}} · ID {{hint.account.id}}</button>
     {{hint.teamName}} · карт: {{hint.maps}} · <a :href="'https://www.opendota.com/matches/'+hint.matchId" target="_blank" rel="noopener noreferrer">{{new Date(hint.startedAt).toLocaleDateString('ru-RU')}}</a>
     <span v-if="hint.nameAtMatch&&hint.nameAtMatch!==hint.account.name"> · в карте {{hint.nameAtMatch}}</span>
    </li></ul>
   </details>
   <RosterCataloguePicker v-if="selected.includes(p.providerPlayerId)" :model-value="accounts[p.providerPlayerId]??null" @update:model-value="accounts[p.providerPlayerId]=$event" kind="players" :catalogue-path="path" :label="'Аккаунт '+(p.name??p.providerPlayerId)" :initial-query="p.name??''" :suggestions="p.candidates" @source="observe"/>
  </div>
  <p>Игроков выбрано {{selected.length}} / 5 · разных аккаунтов {{new Set(pairs.map(p=>p.accountId)).size}} / 5</p>
  <p v-if="new Set(pairs.map(p=>p.accountId)).size<pairs.length" class="warning">Один аккаунт выбран для нескольких игроков. Проверьте их ID.</p>
  <button type="button" :disabled="!valid||!changed" @click="save">{{saving?'Сохраняем…':saved?'Сохранить изменения пятёрки':'Подтвердить пять аккаунтов'}}</button>
 </fieldset>
 <p v-if="error" role="alert">{{error}}</p>
 <button v-if="conflict" type="button" @click="emit('reload')">Перечитать заявку</button>
</template>
<style scoped>
fieldset{min-width:0;border:1px solid var(--color-border);padding:var(--space-3)}label input{width:auto;min-height:0}fieldset>div{margin-block:var(--space-3)}
</style>
