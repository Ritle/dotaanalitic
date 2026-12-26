<script setup lang="ts">
import {computed,ref,onMounted,onBeforeUnmount} from 'vue';
import type {RecentFive} from '@dota/contracts';
import {AccountFiveStateSchema,type AccountFive} from '../../../api/src/modules/upcoming/account-five-contract';
import {readCatalog,dateLabel} from '../catalog';
import {ownerAuth} from '../auth';
import {saveAccountRoles,sameAccountRoles} from '../account-five';
import AccountFiveHistory from './AccountFiveHistory.vue';
import AccountRoleSuggestions from './AccountRoleSuggestions.vue';
const props=defineProps<{path:string;rosterSha:string;fives:RecentFive[];disabled?:boolean}>();
const emit=defineEmits<{saving:[value:boolean]}>();
const readyFives=computed(()=>props.fives.filter(f=>f.map.status==='ready'));
const current=ref<AccountFive|null>(null),loading=ref(true),busy=ref(false),error=ref(''),loaded=ref(false);
const roleNames=['Carry','Mid','Offlane','SemiSupport','Hard Support'];
const editingRoles=ref(false),assignments=ref<Record<string,number>>({}),roleRetry={text:'',id:''};
const roleEdited=ref(false);
const validRoles=computed(()=>!!current.value&&current.value.players.every(p=>Number.isInteger(assignments.value[p.accountId])&&assignments.value[p.accountId]!>=1&&assignments.value[p.accountId]!<=5)&&new Set(current.value.players.map(p=>assignments.value[p.accountId])).size===5);
const changedRoles=computed(()=>!!current.value&&!sameAccountRoles(current.value,assignments.value));
function editRoles(){assignments.value=Object.fromEntries(current.value?.roles?.map(p=>[p.accountId,p.rolePos])??[]);roleEdited.value=false;editingRoles.value=true;error.value='';}
async function confirmRoles(){
 if(props.disabled||busy.value||loading.value||!current.value||!validRoles.value||!changedRoles.value)return;
 busy.value=true;emit('saving',true);error.value='';
 try{const saved=await saveAccountRoles(props.path,current.value,{...assignments.value},roleRetry,controller.signal);
  if(!controller.signal.aborted){current.value=saved;editingRoles.value=false;}}
 catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось сохранить роли.';}
 finally{busy.value=false;emit('saving',false);}
}
const savedPlayers=computed(()=>[...(current.value?.players??[])].sort((a,b)=>
 (current.value?.roles?.find(r=>r.accountId===a.accountId)?.rolePos??6)-(current.value?.roles?.find(r=>r.accountId===b.accountId)?.rolePos??6)));
function role(id:string){const pos=current.value?.roles?.find(r=>r.accountId===id)?.rolePos;return pos?roleNames[pos-1]:'Роль не назначена';}
const controller=new AbortController();onBeforeUnmount(()=>controller.abort());
const post=(body:unknown)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
async function load(){
 loading.value=true;error.value='';
 try{const state=await readCatalog(props.path+'/account-five',AccountFiveStateSchema,controller.signal,post({}));
  if(!controller.signal.aborted){current.value=state.current;loaded.value=true;editingRoles.value=false;}}
 catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось прочитать состав.';}
 finally{loading.value=false;}
}
onMounted(load);
let lastBody='',requestId='';
async function save(five:RecentFive){
 if(props.disabled||!loaded.value||busy.value||loading.value)return;
 const body={expectedRevision:current.value?.revision??0,rosterSha256:props.rosterSha,
  mapId:five.map.mapId,side:five.side,mapSha256:five.map.source.payloadSha256,confirmedByOwner:true};
 const text=JSON.stringify(body);if(text!==lastBody){lastBody=text;requestId=crypto.randomUUID();}
 busy.value=true;emit('saving',true);error.value='';
 try{const state=await readCatalog(props.path+'/select-account-five',AccountFiveStateSchema,controller.signal,post({...body,requestId}));
  if(!controller.signal.aborted){current.value=state.current;editingRoles.value=false;}}
 catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось сохранить состав.';}
 finally{busy.value=false;emit('saving',false);}
}
function name(five:RecentFive,id:string){
 const row=five.map.sides.find(s=>s.side===five.side)?.players?.find(p=>p.accountId===id);
 return row?.name||five.labels.find(l=>l.accountId===id&&!l.aliasProof&&l.source!=='steam_alias')?.name||row?.persona||id;
}
</script>
<template>
 <section class="account-five" aria-label="Ожидаемая пятёрка по сыгранным картам" :aria-busy="loading||busy">
  <header class="five-heading">
   <div><p class="eyebrow">СОСТАВ НА ЭТАП</p><h3>Ожидаемая пятёрка</h3></div>
   <span v-if="current" class="badge">Состав сохранён</span>
   <span v-else-if="!loading&&!error" class="badge pending">Нужен выбор</span>
  </header>
  <p class="description">Участники недавних карт команды. Перед игрой проверьте возможные замены.</p>
  <p v-if="loading" role="status">Читаем сохранённый состав…</p>
  <template v-if="current">
   <ul v-if="!editingRoles" class="player-grid" aria-label="Сохранённые игроки">
    <li v-for="p in savedPlayers" :key="p.accountId">
     <span class="player-role" :class="{pending:!current.roles}">{{role(p.accountId)}}</span>
     <strong>{{p.name}}</strong>
     <a :href="'https://www.dotabuff.com/esports/players/'+p.accountId" target="_blank" rel="noopener noreferrer">ID {{p.accountId}} ↗</a>
    </li>
   </ul>
   <fieldset v-else :disabled="busy||loading||disabled" class="role-editor">
    <legend>Роли сохранённой пятёрки</legend>
    <AccountRoleSuggestions v-if="!current.roles" :key="current.revision" :path="path" :current="current" :assignments="assignments" :edited="roleEdited" :disabled="busy||loading||disabled" @suggest="assignments=$event" />
    <div class="player-grid">
     <label v-for="p in current.players" :key="p.accountId">
      <strong>{{p.name}}</strong><small>ID {{p.accountId}}</small>
      <select v-model.number="assignments[p.accountId]" :aria-label="'Роль '+p.name" @change="roleEdited=true">
       <option :value="undefined" disabled>Выберите роль</option>
       <option v-for="(name,index) in roleNames" :key="index" :value="index+1">{{name}}</option>
      </select>
     </label>
    </div>
    <p v-if="!validRoles" class="role-notice">Назначьте пять разных ролей. Порядок игроков на карте не определяет роли.</p>
    <div class="role-actions"><button type="button" :disabled="!validRoles||!changedRoles" @click="confirmRoles">{{busy?'Сохраняем…':'Сохранить роли пятёрки'}}</button>
     <button type="button" @click="editingRoles=false">Отмена</button></div>
   </fieldset>
   <button v-if="!editingRoles" type="button" :disabled="busy||loading||disabled" @click="editRoles">{{current.roles?'Изменить роли':'Назначить роли'}}</button>
   <p v-if="!current.roles" class="role-notice">Пятёрка сохранена. Роли для этого состава ещё не назначены.</p>
   <details class="evidence"><summary>Источник и время сохранения</summary>
    <p>Сохранены пять аккаунтов · редакция {{current.revision}}</p>
    <p>{{dateLabel(current.recordedAt)}} · карта {{current.map.id}} от {{dateLabel(current.map.startedAt)}}</p>
    <p>Ожидаемый состав этого этапа. Связи игроков PandaScore и общие шаблоны ролей не изменены.</p>
   </details>
   <AccountFiveHistory :path="path" :selection="current" @reload="load"/>
  </template>
  <details v-if="readyFives.length" class="alternatives" :open="!current">
   <summary>{{current?'Выбрать другой состав':'Составы из сыгранных карт'}} <span class="count">{{readyFives.length}}</span></summary>
  <div v-for="five in readyFives" :key="five.map.mapId+'-'+five.side" class="candidate">
   <p class="candidate-meta">{{five.count}} карт вместе · {{five.map.status==='ready'?dateLabel(five.map.startedAt):''}}</p>
   <ul class="player-grid"><li v-for="p in five.map.sides.find(s=>s.side===five.side)?.players" :key="p.accountId">
    <strong>{{name(five,p.accountId)}}</strong><a :href="'https://www.dotabuff.com/esports/players/'+p.accountId" target="_blank" rel="noopener noreferrer">ID {{p.accountId}} ↗</a>
   </li></ul>
   <p class="hint">Карта {{five.map.mapId}} · {{five.map.source.provider}} · сверено {{dateLabel(five.checkedAt)}}</p>
   <button type="button" :disabled="disabled||!loaded||loading||busy||five.count<2" @click="save(five)">{{busy?'Сохраняем…':'Сохранить эту ожидаемую пятёрку'}}</button>
  </div>
  </details>
  <p v-else-if="!loading&&!current&&!error" class="description">Подходящих карт пока нет. Откройте заявку и поиск аккаунтов ниже.</p>
  <p v-if="error" role="alert" class="error">{{error}}</p>
  <button v-if="error" type="button" :disabled="loading||busy" @click="load">Перечитать сохранённый состав</button>
 </section>
</template>
<style scoped>
.account-five{padding:var(--space-6);border:1px solid var(--color-border);border-radius:var(--radius-lg);background:var(--color-surface);margin-bottom:var(--space-4)}
.five-heading{display:flex;align-items:center;justify-content:space-between;gap:var(--space-3);flex-wrap:wrap}
.eyebrow{font-size:.72rem;letter-spacing:.1em;color:var(--color-muted);margin:0 0 var(--space-2)}
h3{margin:0;font-size:1.25rem}.description,.candidate-meta,.evidence{color:var(--color-muted);font-size:.9rem}
.badge{font-size:.8rem;color:var(--color-success);padding:var(--space-2) var(--space-3);border:1px solid currentColor;border-radius:var(--radius-md)}
.pending{color:var(--color-warning)}
.player-grid{list-style:none;padding:0;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:var(--space-3);margin:var(--space-4) 0}
.player-grid li{display:flex;flex-direction:column;gap:var(--space-2);min-width:0;padding:var(--space-4);border:1px solid var(--color-border);border-radius:var(--radius-md);background:var(--color-elevated);overflow-wrap:anywhere}
.player-grid strong{font-size:1.05rem}.player-grid a,.player-role{font-size:.8rem}.player-grid a{color:var(--color-muted)}
.role-notice{color:var(--color-warning);font-size:.9rem;margin-block:var(--space-3)}
summary{cursor:pointer;padding-block:var(--space-3)}.evidence p{margin-block:var(--space-2)}
.alternatives{border-top:1px solid var(--color-border);margin-top:var(--space-3)}.count{color:var(--color-muted);margin-left:var(--space-2)}
.candidate+.candidate{border-top:1px solid var(--color-border);margin-top:var(--space-4);padding-top:var(--space-3)}.error{color:var(--color-danger)}
.role-editor{border:0;padding:0;min-width:0;margin-top:var(--space-4)}.role-editor label{display:flex;flex-direction:column;gap:var(--space-2);min-width:0;overflow-wrap:anywhere}.role-editor small{color:var(--color-muted)}.role-editor select{width:100%;min-width:0}.role-actions{display:flex;gap:var(--space-3);flex-wrap:wrap}
@media(max-width:900px){.player-grid{grid-template-columns:repeat(auto-fit,minmax(130px,1fr))}}
</style>
