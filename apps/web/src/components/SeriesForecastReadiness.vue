<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from 'vue';
import {useQuery,useQueryClient} from '@tanstack/vue-query';
import type {UpcomingMatch} from '@dota/contracts';
import {SeriesForecastReadinessSchema,SeriesPatchPracticeSchema,type SeriesPatchPracticeLineups} from '../../../../packages/contracts/dist/series/forecast.js';
import {SeriesJournalEntrySchema,SeriesJournalHistorySchema} from '../../../../packages/contracts/dist/series/journal.js';
import {readCatalog,dateLabel,CatalogRequestError} from '../catalog';
import {accountAccess,ownerAuth} from '../auth';
import {readJournal} from '../journal';
const props=defineProps<{match:UpcomingMatch;lineups:SeriesPatchPracticeLineups|null;labels:Record<string,string>;teamNames:[string,string]}>();
const cache=useQueryClient();
const pending=ref<{requestId:string;baseRevision:number}|null>(null);
const busy=ref(false),savedRevision=ref<number|null>(null),saveError=ref('');
let active:AbortController|undefined;
onBeforeUnmount(()=>active?.abort());
const readiness=useQuery({queryKey:computed(()=>['series-forecast-readiness',props.match.providerMatchId]),retry:false,staleTime:60000,
 queryFn:({signal})=>readCatalog(`upcoming/${props.match.providerMatchId}/series-forecast/readiness`,SeriesForecastReadinessSchema,signal)});
const format=computed(()=>readiness.data.value?.bestOf??props.match.seriesBestOf);
const modelAwaitingValidation=computed(()=>readiness.data.value?.reasons.includes('SERIES_MODEL_NOT_VALIDATED'));
const scheduleReasons=computed(()=>readiness.data.value?.reasons.filter(code=>code!=='SERIES_MODEL_NOT_VALIDATED')??[]);
const practiceQuery=computed(()=>props.lineups?new URLSearchParams({
 teamA:props.lineups.teamA.join(','),teamB:props.lineups.teamB.join(','),
}).toString():'');
const practice=useQuery({
 queryKey:computed(()=>['series-patch-practice',props.match.providerMatchId,practiceQuery.value] as const),
 enabled:computed(()=>!!practiceQuery.value&&readiness.data.value?.bestOf===3&&scheduleReasons.value.length===0),
 staleTime:60000,retry:false,
 queryFn:({signal,queryKey:[,id,query]})=>readCatalog(`upcoming/${id}/series-forecast/patch-practice?${query}`,SeriesPatchPracticeSchema,signal),
});
const practiceData=computed(()=>practice.data.value?.status==='ready'?practice.data.value:null);
const canSave=computed(()=>accountAccess.value?.role==='owner' && (pending.value!==null ||
 (readiness.data.value?.bestOf===3 && modelAwaitingValidation.value && scheduleReasons.value.length===0 && !!props.match.eventSeries)));
async function saveAttempt(){
 if(busy.value || !canSave.value || !ownerAuth.value)return;
 const matchId=props.match.providerMatchId,csrfToken=ownerAuth.value.csrfToken;
 const controller=new AbortController();
 active=controller;busy.value=true;saveError.value='';savedRevision.value=null;
 try{
  if(!pending.value){
   const history=await readJournal('/series/'+encodeURIComponent(matchId),SeriesJournalHistorySchema,controller.signal);
   if(controller.signal.aborted || ownerAuth.value?.csrfToken!==csrfToken || accountAccess.value?.role!=='owner')return;
   pending.value={requestId:crypto.randomUUID(),baseRevision:history.items[0]?.revision??0};
  }
  const saved=await readCatalog(`upcoming/${matchId}/series-forecast/attempts`,SeriesJournalEntrySchema,controller.signal,{
   method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrfToken},body:JSON.stringify(pending.value)
  });
  if(controller.signal.aborted)return;
  pending.value=null;
  savedRevision.value=saved.revision;
  void cache.invalidateQueries({queryKey:['forecast-journal-series']});
  void cache.invalidateQueries({queryKey:['forecast-journal-series-history',matchId]});
 }catch(error){
  if(controller.signal.aborted)return;
  if(error instanceof CatalogRequestError && error.status===409){
   pending.value=null;
   saveError.value='Расписание или история встречи изменились. Проверьте актуальные сведения и сохраните попытку снова.';
   void readiness.refetch();
  }else{
   saveError.value=pending.value?'Сохранение не подтверждено. Повторите тот же запрос.':'Не удалось прочитать историю встречи. Попробуйте снова.';
  }
 }finally{busy.value=false;}
}
const reason=(code:string)=>({SERIES_FORMAT_UNKNOWN:'Формат встречи пока неизвестен.',SERIES_FORMAT_UNSUPPORTED:'Этот формат пока не поддерживается. Для BO2 нужно отдельно учитывать ничью.',
 SERIES_SCHEDULE_UNAVAILABLE:'Обновите расписание: сведения о встрече ещё не сохранены.',SCHEDULE_SOURCE_STALE:'Расписание устарело. Обновите список встреч.',
 SCHEDULE_NOT_UPCOMING:'Встреча уже не находится в предстоящих.',SCHEDULE_START_UNKNOWN:'Время начала встречи неизвестно.',
 SCHEDULE_ALREADY_STARTED:'Встреча уже началась. Новый предматчевый прогноз недоступен.',SCHEDULE_OPPONENTS_INCOMPLETE:'В расписании ещё не определены две команды.'
 } as Record<string,string>)[code]??'Для прогноза требуется проверить сведения о встрече.';
</script>
<template><section class="series-forecast" aria-label="Прогноз всей встречи">
 <h3>Победитель встречи{{format?` · BO${format}`:''}}</h3>
 <p>По пятёркам, до начала встречи. Результат относится ко всей серии. Драфт анализируется отдельно для каждой карты.</p>
 <p v-if="readiness.isPending.value" role="status">Проверяем готовность прогноза…</p>
 <p v-if="readiness.error.value" role="alert">Не удалось проверить готовность прогноза встречи. <button @click="readiness.refetch()">Повторить проверку</button></p>
 <template v-if="readiness.data.value">
  <p v-if="modelAwaitingValidation" role="status"><strong>Прогноз серии пока недоступен.</strong> Модель победителя встречи ещё не прошла независимую проверку на целых сериях.</p>
  <p v-for="code in scheduleReasons" :key="code" class="hint">{{reason(code)}}</p>
  <small v-if="readiness.data.value.sourceFetchedAt">Расписание получено: {{dateLabel(readiness.data.value.sourceFetchedAt)}}</small>
 </template>
 <div v-if="format===3 && readiness.data.value && scheduleReasons.length===0" class="patch-practice">
  <h4>Практика на последней подтверждённой версии игры</h4>
  <p v-for="row in readiness.data.value?.tournamentCoverage" :key="row.teamId" :class="row.loaded<row.expected?'warning':'hint'">
   {{match.opponents.find(t=>t.providerTeamId===row.teamId)?.name??row.teamId}} ·
   {{row.loaded<row.expected?'История турнира загружена частично.':'Карты из сверки загружены.'}}
   Из {{row.expected}} сыгранных карт подтверждены протоколы {{row.verified}}, в рабочей истории {{row.loaded}}.
   Сетка турнира на {{dateLabel(row.observedAt)}}.
  </p>
  <p v-if="!lineups">Подтвердите обе пятёрки, чтобы увидеть историю игроков.</p>
  <p v-else-if="practice.isPending.value && !practice.error.value" role="status">Загружаем профессиональные карты…</p>
  <p v-else-if="practice.error.value" role="alert">Не удалось загрузить историю. <button type="button" @click="practice.refetch()">Повторить</button></p>
  <template v-else-if="practiceData">
   <p v-if="practiceData.basis==='replay'">{{practiceData.patchLabel}} · версия по реплею профессиональной карты от {{dateLabel(practiceData.observedAt)}}.</p>
   <p v-else>{{practiceData.patchLabel}} · подтверждена на {{dateLabel(practiceData.observedAt)}}.</p>
   <p class="hint">Рабочая история с {{dateLabel(practiceData.fromAt)}} по {{dateLabel(practiceData.checkedAt)}}. Ноль означает отсутствие загруженных карт на этой версии, а не отсутствие опыта.</p>
   <p v-if="practiceData.descriptiveArchive?.status==='ready'" class="hint">Дополнительный архив · {{practiceData.descriptiveArchive.mapCount}} карт вне рабочей истории. Подтверждённая версия определяется по заголовку реплея и проверенной сборке сервера; при недостатке или конфликте доказательств версия неизвестна. Архив показан отдельно и не добавлен в данные модели.<span v-if="practiceData.descriptiveArchive.fetchedAt"> Источник получен {{dateLabel(practiceData.descriptiveArchive.fetchedAt)}}.</span><span v-if="practiceData.descriptiveArchive.patchEvidence?.reviewedAt"> Последняя проверка версии {{dateLabel(practiceData.descriptiveArchive.patchEvidence.reviewedAt)}}.</span></p>
   <p v-else-if="practiceData.descriptiveArchive?.status==='unavailable'" class="warning">Дополнительный архив недоступен либо аккаунты требуют уточнения. Ниже показана только рабочая история.</p>
   <div class="practice-teams">
    <table v-for="(side,index) in [practiceData.teamA,practiceData.teamB]" :key="index">
     <caption>{{teamNames[index]}}</caption>
     <thead><tr><th scope="col">Игрок</th><th scope="col">На версии</th><th scope="col">Версия неизвестна</th><template v-if="practiceData.descriptiveArchive?.status==='ready'"><th scope="col">Архив · на версии</th><th scope="col">Архив · другие версии</th><th scope="col">Архив · версия неизвестна</th></template></tr></thead>
     <tbody><tr v-for="p in side" :key="p.playerId">
      <th scope="row">{{labels['player:'+p.playerId]??`Игрок ${p.playerId}`}}</th><td>{{p.knownPatchMaps}}</td><td>{{p.unknownPatchMaps}}</td>
      <template v-if="practiceData.descriptiveArchive?.status==='ready'">
       <td>{{practiceData.descriptiveArchive.players.find(row=>row.playerId===p.playerId)?.knownPatchMaps??'—'}}</td>
       <td>{{practiceData.descriptiveArchive.players.find(row=>row.playerId===p.playerId)?.otherPatchMaps??'—'}}</td>
       <td>{{practiceData.descriptiveArchive.players.find(row=>row.playerId===p.playerId)?.unknownPatchMaps??'—'}}</td>
      </template>
     </tr></tbody>
    </table>
   </div>
  </template>
  <p v-else-if="practice.data.value?.status==='unavailable'">{{{
   PATCH_UNKNOWN:'В локальном реестре пока нет подтверждённой версии игры.',
   LINEUP_UNKNOWN:'Часть игроков отсутствует в локальном каталоге.',
   WINDOW_TOO_LARGE:'В локальном архиве слишком много карт для этого среза.',
   SCHEDULE_UNAVAILABLE:'Обновите расписание и проверьте время встречи.',
  }[practice.data.value.reason]}}</p>
 </div>
 <div v-if="canSave||savedRevision!==null||saveError" class="attempt-action">
  <button v-if="canSave" type="button" :disabled="busy" @click="saveAttempt">
   {{busy?'Сохраняем…':pending?'Повторить сохранение':'Сохранить попытку BO3'}}
  </button>
  <p v-if="saveError" role="alert">{{saveError}}</p>
  <p v-if="savedRevision!==null" role="status">Попытка сохранена · версия {{savedRevision}}.</p>
  <RouterLink v-if="savedRevision!==null" to="/forecast-journal">Открыть журнал прогнозов</RouterLink>
 </div>
</section></template>
<style scoped>
.series-forecast{margin-block:var(--space-4);padding:var(--space-4);border:1px solid var(--color-border);border-radius:var(--radius-sm);overflow-wrap:anywhere}
.attempt-action{margin-block-start:var(--space-3)}
.patch-practice{margin-block-start:var(--space-4)}
.practice-teams{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr));gap:var(--space-4)}
.practice-teams th,.practice-teams td{padding:var(--space-2);text-align:left}
.practice-teams caption{text-align:left;font-weight:bold}
</style>
