<script setup lang="ts">
import {computed,ref} from 'vue';
import {useQuery} from '@tanstack/vue-query';
import {ResearchBO3ResponseSchema,researchBO3Methods,researchBO3Reason,researchBO3Statuses}
  from '../../../../packages/contracts/dist/journal/research-bo3.js';
import {dateLabel} from '../catalog';
import {metricLabel,readJournal} from '../journal';

const journal=useQuery({queryKey:['forecast-journal-research-bo3'],
  queryFn:({signal})=>readJournal('/research-bo3',ResearchBO3ResponseSchema,signal),retry:false});
const summary=computed(()=>journal.data.value?.status==='available'?journal.data.value.summary:null);
const unavailable=computed(()=>journal.data.value?.status==='unavailable'?journal.data.value.reason:null);
const verdict=ref<keyof typeof researchBO3Statuses|''>('');
const visibleMatches=computed(()=>{
  const matches=summary.value?.matches??[];
  return verdict.value?matches.filter(match=>match.status===verdict.value):matches;
});
const groups=[
  {key:'matched',label:'Обе пятёрки совпали'},
  {key:'account_difference',label:'Есть расхождение аккаунтов'},
  {key:'unconfirmed',label:'Пятёрки не сверены'}
] as const;
</script>

<template>
  <section class="panel" aria-labelledby="research-bo3-title">
    <h2 id="research-bo3-title">Исследовательские BO3 · DreamLeague</h2>
    <button type="button" :disabled="journal.isFetching.value" @click="journal.refetch()">Обновить исследование</button>
    <p v-if="journal.isFetching.value" role="status">Загружаем исследовательский журнал…</p>
    <p v-if="journal.isError.value || unavailable==='source_unavailable'" role="alert">Общий журнал временно недоступен.</p>
    <p v-else-if="unavailable==='not_configured'">Подключение к общему журналу не настроено.</p>
    <template v-if="summary">
      <p>Кандидат <code>{{summary.candidateId}}</code> · {{summary.total.series}} серий в журнале.</p>
      <p v-if="summary.latestEvidenceAt">Последнее наблюдение {{dateLabel(summary.latestEvidenceAt)}}.</p>
      <p v-if="!summary.matches.length">В общем журнале пока нет исследовательских серий.</p>
      <template v-else>
        <p><strong>Точность {{metricLabel(summary.total.accuracy,true)}}</strong>
          · проверено {{summary.total.evaluated}} · верно {{summary.total.correct}} · ошибок {{summary.total.incorrect}}
          · ожидают {{summary.total.pending}} · пропущено {{summary.total.skipped}} · исключено {{summary.total.excluded}}</p>
        <ul class="lineup-summary">
          <li v-for="group in groups" :key="group.key">{{group.label}} ·
            {{summary.byLineup[group.key].correct}} из {{summary.byLineup[group.key].evaluated}} верных
            · точность {{metricLabel(summary.byLineup[group.key].accuracy,true)}}</li>
        </ul>
        <div class="verdict-filter">
          <label for="research-bo3-verdict">Вердикт</label>
          <select id="research-bo3-verdict" v-model="verdict">
            <option value="">Все вердикты</option>
            <option v-for="(label,status) in researchBO3Statuses" :key="status" :value="status">{{label}}</option>
          </select>
          <span role="status">Показано {{visibleMatches.length}} из {{summary.matches.length}}</span>
        </div>
        <p v-if="!visibleMatches.length">Серий с выбранным вердиктом пока нет.</p>
        <div v-else class="table-scroll" role="region" aria-label="Результаты исследования BO3" tabindex="0">
          <table>
            <thead>
              <tr><th scope="col">Встреча</th><th scope="col">Фаворит модели</th><th scope="col">Итог BO3</th>
                <th scope="col">Оценка</th><th scope="col">Сверка порядка</th><th scope="col">Протоколы</th></tr>
            </thead>
            <tbody>
              <tr v-for="match in visibleMatches" :key="match.meetingId">
                <th scope="row">{{match.teams}}</th><td>{{match.favorite??'—'}}</td>
                <td>
                  <strong v-if="match.score">{{match.score.teamA}}:{{match.score.teamB}}</strong>
                  <span v-else>—</span>
                  <small v-if="match.winner">Победитель {{match.winner}}</small>
                  <small v-if="match.verifiedAt">Сверено {{dateLabel(match.verifiedAt)}}</small>
                </td>
                <td><strong :class="match.status">{{researchBO3Statuses[match.status]}}</strong>
                  <small v-for="reason in match.reasons" :key="reason">{{researchBO3Reason(reason)}}</small></td>
                <td>{{match.orderMethod?researchBO3Methods[match.orderMethod]:'—'}}</td>
                <td>{{match.receiptProgress?`${match.receiptProgress.received}/${match.receiptProgress.required}`:'—'}}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.table-scroll{max-width:100%;overflow:auto}
table{width:100%;min-width:780px}
td,th{text-align:left;vertical-align:top}
small{display:block;color:var(--color-muted);margin-top:var(--space-2)}
.correct{color:var(--color-success)}
.incorrect{color:var(--color-danger)}
.lineup-summary{padding-inline-start:var(--space-5)}
.verdict-filter{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-3);margin-block:var(--space-4)}
</style>
