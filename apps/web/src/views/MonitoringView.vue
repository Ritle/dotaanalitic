<script setup lang="ts">
import {useQuery} from '@tanstack/vue-query';
import {MonitoringResponseSchema} from '../../../../packages/contracts/src/monitoring';
import {readCatalog,dateLabel} from '../catalog';
const status=useQuery({queryKey:['monitoring-h2'],retry:false,staleTime:10000,refetchInterval:60000,
 queryFn:({signal})=>readCatalog('monitoring',MonitoringResponseSchema,signal)});
const label=(key:string)=>key==='fissure-2027-january'?'FISSURE · январь':'DreamLeague 31';
const at=(value:string|null)=>value?dateLabel(value):'Нет сведений';
const provider=(value:string)=>({
 no_provider_stage_candidates:'Этапов пока нет',source_check_incomplete:'Ошибка чтения',
 provider_schedule_pending_official_crosscheck:'Список получен',no_future_match_rows:'Будущих встреч пока нет',
 watch_deadline_reached:'Окно наблюдения закрыто',watch_window_reached:'Окно наблюдения закрыто',
} as Record<string,string>)[value]??'Требуется сверка';
const organizer=(value:string)=>({
 section_unchanged:'Без изменений',section_changed:'Раздел изменился',document_changed:'Страница изменилась',
 source_unavailable:'Источник недоступен',checker_unavailable:'Проверка недоступна',invalid_reference:'Нужно проверить исходный документ',
 watch_deadline_reached:'Окно наблюдения закрыто',
} as Record<string,string>)[value]??'Нужна сверка страницы';
</script>
<template>
 <section class="panel" aria-label="Состояние источников">
  <RouterLink to="/">← Личный кабинет</RouterLink>
  <div class="account-row"><h1>Состояние источников</h1>
   <button :disabled="status.isFetching.value" @click="status.refetch()">Обновить статус</button></div>
  <p>Проверка расписания FISSURE и DreamLeague 31 работает на VPS каждый час. Здесь показаны сохранённые результаты.</p>
  <p v-if="status.isPending.value" role="status">Загружаем состояние мониторинга…</p>
  <p v-else-if="status.error.value" role="alert">Не удалось прочитать состояние. Повторите обновление статуса.</p>
  <p v-else-if="status.data.value?.status==='unavailable'" role="status">
   {{status.data.value.reason==='not_configured'?'Чтение общего статуса ещё не подключено.':'Общий статус сейчас недоступен. Повторите позже.'}}
  </p>
  <template v-else-if="status.data.value?.status==='available'">
   <p v-if="status.data.value.publicationStale" class="warning" role="alert">Сводка давно не обновлялась. Показаны последние сохранённые сведения.</p>
   <p v-if="status.data.value.snapshot.receiptError" class="error" role="alert">Не удалось проверить сохранённый отчёт мониторинга.</p>
   <p v-if="status.data.value.snapshot.service==='failed'" class="error" role="alert">Последний запуск мониторинга завершился ошибкой.</p>
   <p v-if="status.data.value.snapshot.timer==='inactive'||status.data.value.snapshot.enabled===false" class="warning" role="alert">Автоматический опрос остановлен или отключён.</p>
   <dl>
    <dt>Расписание опроса</dt><dd>{{status.data.value.snapshot.timer==='active'?'Таймер активен':status.data.value.snapshot.timer==='inactive'?'Таймер остановлен':status.data.value.snapshot.timer==='failed'?'Ошибка таймера':'Состояние таймера неизвестно'}}</dd>
    <dt>Последний опрос</dt><dd>{{at(status.data.value.snapshot.lastPoll?.checkedAt??null)}}</dd>
    <dt>Последний успешный опрос</dt><dd>{{at(status.data.value.snapshot.lastSuccessfulAt)}}</dd>
    <dt>Следующий запуск</dt><dd>{{at(status.data.value.snapshot.nextAt)}}</dd>
    <dt>Сводка обновлена на VPS</dt><dd>{{at(status.data.value.snapshot.observedAt)}}</dd>
   </dl>
   <p v-if="status.data.value.pollOverdue" class="warning" role="alert">Свежего отчёта опроса пока нет. Проверьте состояние мониторинга.</p>
   <div v-if="status.data.value.snapshot.lastPoll" class="table-scroll" role="region" aria-label="Результаты по турнирам" tabindex="0">
    <table><thead><tr><th>Турнир</th><th>Результат опроса</th><th>PandaScore</th><th>Организатор</th><th>Этапы</th><th>Встречи</th><th>Готовые пары</th></tr></thead>
     <tbody><tr v-for="edition in status.data.value.snapshot.lastPoll.editions" :key="edition.key">
      <th scope="row">{{label(edition.key)}}</th>
      <td>{{edition.health==='ok'?'Данные прочитаны':edition.health==='closed'?'Окно наблюдения закрыто':'Не все источники доступны'}}</td>
      <td>{{provider(edition.provider)}}</td><td>{{organizer(edition.organizer)}}</td>
      <td>{{edition.stages??'Нет сведений'}}</td><td>{{edition.meetings??'Нет сведений'}}</td><td>{{edition.pairs??'Нет сведений'}}</td>
     </tr></tbody></table>
   </div>
   <p v-if="status.data.value.snapshot.lastPoll?.editions.every(e=>e.stages===0)" role="status">Подходящих этапов пока нет в ответах источника. Число будущих встреч остаётся неизвестным.</p>
   <p class="hint">«Нет сведений» означает, что список ещё неизвестен. Ноль означает проверенный список без записей. Статус мониторинга не является допуском модели или прогнозом.</p>
   <p class="hint">Прочитано приложением: {{at(status.data.value.readAt)}}</p>
  </template>
 </section>
</template>
<style scoped>
dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-2)}
dd{margin:0;overflow-wrap:anywhere}.table-scroll{overflow:auto}table{width:100%;min-width:540px}
th,td{text-align:left;padding:var(--space-2);vertical-align:top}
</style>
