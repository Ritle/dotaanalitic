<script setup lang="ts">
import {ref,onMounted,onBeforeUnmount} from 'vue';
import type {AccountFive} from '../../../api/src/modules/upcoming/account-five-contract';
import {AccountRoleReportSchema,type AccountRoleReport} from '../../../api/src/modules/upcoming/account-role-contract';
import {suggestedAccountRoles} from '../account-role-suggestions';
import {readCatalog,dateLabel} from '../catalog';
import {ownerAuth} from '../auth';
const props=defineProps<{path:string;current:AccountFive;assignments:Record<string,number>;edited:boolean;disabled?:boolean}>();
const emit=defineEmits<{suggest:[roles:Record<string,number>,report:AccountRoleReport]}>();
const report=ref<AccountRoleReport|null>(null),loading=ref(false),error=ref(''),applied=ref(false);
const controller=new AbortController();onBeforeUnmount(()=>controller.abort());
const names=['Carry','Mid','Offlane','SemiSupport','Hard Support'];
async function load(){
 if(loading.value||props.disabled||props.current.roles)return;
 const revision=props.current.revision;loading.value=true;error.value='';report.value=null;
 try{
  const result=await readCatalog(props.path+'/account-role-suggestions',AccountRoleReportSchema,controller.signal,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify({revision})});
  if(controller.signal.aborted||props.current.revision!==revision)return;
  if(result.revision!==revision||result.players.some(p=>!props.current.players.some(k=>k.accountId===p.accountId)))throw Error('Состав изменился. Перечитайте пятёрку.');
  report.value=result;
  const roles=suggestedAccountRoles(props.current,result,props.assignments,props.edited);
  if(roles&&!props.disabled){emit('suggest',roles,result);applied.value=true;}
 }catch{if(!controller.signal.aborted)error.value='Подсказки ролей недоступны или состав изменился. Роли можно назначить вручную.';}
 finally{loading.value=false;}
}
onMounted(load);
</script>
<template>
 <aside aria-label="Роли по частоте игр" class="role-suggestions">
  <p v-if="loading" role="status">Определяем основные роли по недавним pro-картам…</p>
  <template v-if="report">
   <p v-if="applied" role="status">Основные роли определены по частоте игр. При необходимости их можно исправить.</p>
   <p v-if="report.status==='unavailable'">Недостаточно доступных позиционных данных. Это не означает отсутствие опыта игроков.</p>
   <ul v-else>
    <li v-for="p in report.players" :key="p.accountId">
     <strong>{{current.players.find(k=>k.accountId===p.accountId)?.name}}</strong>:
     {{p.rolePos?names[p.rolePos-1]:'роль неоднозначна'}} · {{p.topCount}} из {{p.n}} карт
     <span v-if="p.reasons.includes('tie')"> · равная частота</span>
     <span v-if="p.reasons.includes('duplicate_role')"> · эта роль основная ещё у одного игрока</span>
     <span v-if="p.reasons.includes('small_sample')"> · мало данных</span>
     <small>{{p.scope==='exact_five'?'С текущей пятёркой':'История игрока в разных составах'}}</small>
    </li>
   </ul>
   <details><summary>Источник и объём проверки</summary>
    <p>Оценки позиций STRATZ · последние {{report.windowDays}} дней · проверено {{report.sampledMaps}} из {{report.availableMaps}} доступных pro-карт (не более {{report.maxMaps}} за запрос).</p>
    <p>Получено: {{dateLabel(report.players.flatMap(p=>p.evidence.map(e=>e.fetchedAt)).sort().at(-1)??null)}}. Частота роли не является вероятностью её правильности.</p>
    <p v-if="report.reason">Источник временно недоступен или отключён. Ручной выбор доступен.</p>
   </details>
  </template>
  <p v-if="error" role="status">{{error}}</p>
  <button v-if="error||report?.status==='unavailable'" type="button" :disabled="loading||disabled" @click="load">Повторить поиск ролей</button>
 </aside>
</template>
<style scoped>
.role-suggestions{padding:var(--space-3);border-left:3px solid var(--color-accent);margin-block:var(--space-3)}
ul{padding-left:var(--space-4)}li{margin-block:var(--space-2)}small{display:block;color:var(--color-muted)}
</style>
