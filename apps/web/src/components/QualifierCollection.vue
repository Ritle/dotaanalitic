<script setup lang="ts">
import {ref,onBeforeUnmount} from 'vue';
import {QualifierStageStatusSchema,type QualifierBindingSchema} from '../../../api/src/modules/upcoming/qualifier-contract';
import {ownerAuth} from '../auth';
import {readCatalog,dateLabel} from '../catalog';
const props=defineProps<{tournamentId:string;label:string}>();
const stage=ref<ReturnType<typeof QualifierStageStatusSchema.parse>['stage']>(null);
const league=ref(''),label=ref(props.label),url=ref(''),from=ref(''),until=ref(''),exclusive=ref(false);
const busy=ref(false),loaded=ref(false),error=ref('');
const lifetime=new AbortController();
onBeforeUnmount(()=>lifetime.abort());
const path='upcoming/tournaments/'+props.tournamentId+'/closed-qualifier';
async function request(action='',body?:object){
  if(busy.value)return;
  busy.value=true;error.value='';
  try{
    const init=body?{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)}:undefined;
    stage.value=(await readCatalog(path+action,QualifierStageStatusSchema,lifetime.signal,init)).stage;
    loaded.value=true;
  }catch(e){if(!lifetime.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось получить настройку.';}
  finally{busy.value=false;}
}
function confirm(){
  const data:ReturnType<typeof QualifierBindingSchema.parse>={leagueId:league.value.trim(),label:label.value.trim(),bracketUrl:url.value.trim(),
    fromAt:new Date(from.value+'Z').toISOString(),untilAt:new Date(until.value+'Z').toISOString(),exclusiveWindow:true};
  if(exclusive.value)void request('',data);
}
const reasons:Record<string,string>={pending:'Ожидает фоновой проверки',scanned:'Сетка проверена',empty:'В сетке пока нет карт периода',
  source_conflict:'Есть расхождение источников',league_conflict:'ID лиги расходится',source_error:'Источник временно недоступен',
  missing_source:'Ожидаем полные сведения карты',token_missing:'Для сверки нужен токен STRATZ у worker',
  rate_limited:'Ожидаем восстановления квоты',not_completed:'Ожидаем завершения карты',dismissed:'Исключено владельцем'};
</script>
<template>
 <details @toggle="!loaded && ($event.target as HTMLDetailsElement).open && request()">
  <summary>Автосбор закрытой квалификации</summary>
  <p v-if="busy" role="status">Загружаем…</p>
  <p v-if="error" role="alert">{{error}} <button type="button" :disabled="busy" @click="request()">Перечитать</button></p>
  <template v-if="stage">
   <p><a :href="stage.bracketUrl">{{stage.label}}</a> · лига {{stage.leagueId}} · {{dateLabel(stage.fromAt)}} — {{dateLabel(stage.untilAt)}}</p>
   <p role="status">{{reasons[stage.status]??stage.status}} · проверено карт {{stage.verified}} · в очереди {{stage.pending}} · требуют проверки {{stage.issues.filter(i=>i.reason!=='dismissed').length}}</p>
   <p v-if="stage.lastScan">Сетка получена {{dateLabel(stage.lastScan)}}</p>
   <ul v-if="stage.issues.length"><li v-for="issue in stage.issues" :key="issue.matchId">
    <a :href="`https://www.opendota.com/matches/${issue.matchId}`">Карта {{issue.matchId}}</a> ·
    <a :href="`https://stratz.com/matches/${issue.matchId}`">STRATZ</a> · {{reasons[issue.reason]??issue.reason}}
    <template v-if="['source_conflict','missing_source','dismissed'].includes(issue.reason)">
     <button type="button" :disabled="busy" @click="request('/review',{stageId:stage.id,matchId:issue.matchId,action:'retry'})">Проверить снова</button>
     <button v-if="issue.reason!=='dismissed'" type="button" :disabled="busy" @click="request('/review',{stageId:stage.id,matchId:issue.matchId,action:'dismiss'})">Исключить из этапа</button>
    </template>
   </li></ul>
   <button type="button" :disabled="busy" @click="request()">Обновить статус</button>
   <button type="button" :disabled="busy" @click="request('/disable',{stageId:stage.id})">Отключить этап</button>
  </template>
  <form v-else-if="loaded" @submit.prevent="confirm">
   <label>Название этапа и регион <input v-model="label" required maxlength="160" /></label>
   <label>Игровой ID лиги Dota <input v-model="league" required pattern="[1-9][0-9]*" inputmode="numeric" /></label>
   <label>Ссылка на сетку <input v-model="url" required type="url" placeholder="https://" /></label>
   <label>Начало этапа UTC <input v-model="from" required type="datetime-local" /></label>
   <label>Конец периода UTC, исключительно <input v-model="until" required type="datetime-local" /></label>
   <label><input v-model="exclusive" type="checkbox" required /> По сетке в этой игровой лиге в указанный период проходят только матчи выбранной закрытой квалификации.</label>
   <button type="submit" :disabled="busy||!exclusive">Подтвердить этап и включить автосбор</button>
  </form>
 </details>
</template>
