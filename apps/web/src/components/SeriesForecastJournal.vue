<script setup lang="ts">
import {computed,ref} from 'vue';
import {useQuery} from '@tanstack/vue-query';
import {SeriesJournalFeedSchema} from '../../../../packages/contracts/dist/series/journal.js';
import {readJournal} from '../journal';
import {dateLabel} from '../catalog';
import SeriesJournalHistory from './SeriesJournalHistory.vue';
import SeriesJournalScore from './SeriesJournalScore.vue';

type Cursor=NonNullable<Awaited<ReturnType<typeof loadPage>>['nextCursor']>;
const pages=ref<(Cursor|null)[]>([null]);
const cursor=computed(()=>pages.value.at(-1)??null);
function loadPage(cursor:{asOf:string;before:string}|null,signal:AbortSignal) {
  const query=cursor?'?'+new URLSearchParams(cursor).toString():'';
  return readJournal('/series'+query,SeriesJournalFeedSchema,signal);
}
const feed=useQuery({queryKey:computed(()=>['forecast-journal-series',cursor.value] as const),
  queryFn:({queryKey,signal})=>loadPage(queryKey[1],signal),retry:false});
async function refresh() {
  if(cursor.value) pages.value=[null];
  else await feed.refetch();
}
</script>

<template>
  <section class="panel" aria-labelledby="series-journal-title">
    <h2 id="series-journal-title">Предматчевые расчёты BO3</h2>
    <button :disabled="feed.isFetching.value" @click="refresh">Обновить серии</button>
    <p v-if="feed.isFetching.value" role="status">Загружаем серии…</p>
    <p v-if="feed.error.value" role="alert">Не удалось загрузить журнал BO3. Обновите серии.</p>
    <p v-if="feed.data.value?.items.length===0">Сохранённых попыток BO3 пока нет.</p>
    <div v-if="feed.data.value?.items.length" class="table-scroll" role="region" aria-label="Таблица BO3" tabindex="0">
      <table>
        <thead><tr>
          <th scope="col">Встреча</th><th scope="col">Начало по расписанию</th>
          <th scope="col">Последняя попытка</th><th scope="col">Статус</th><th scope="col">Счёт BO3</th><th scope="col">История</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in feed.data.value.items" :key="row.id">
            <th scope="row">{{row.snapshot.teamA.name || 'ID '+row.snapshot.teamA.providerTeamId}} —
              {{row.snapshot.teamB.name || 'ID '+row.snapshot.teamB.providerTeamId}}</th>
            <td>{{dateLabel(row.snapshot.scheduledAt)}}</td>
            <td>{{dateLabel(row.snapshot.checkedAt)}}<small>Версия {{row.revision}}</small></td>
            <td><strong>Прогноз не выдан</strong><small>Модель BO3 ожидает независимой проверки.</small></td>
            <td><SeriesJournalScore :match-id="row.snapshot.providerMatchId" :result="row.result" @updated="feed.refetch()" /></td>
            <td><SeriesJournalHistory :match-id="row.snapshot.providerMatchId" :as-of="row.id" /></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="pagination">
      <button v-if="pages.length>1" @click="pages=pages.slice(0,-1)">Предыдущая страница серий</button>
      <button v-if="feed.data.value?.nextCursor" @click="pages=[...pages,feed.data.value.nextCursor]">Следующая страница серий</button>
    </div>
  </section>
</template>

<style scoped>
.table-scroll{max-width:100%;overflow:auto}
table{width:100%;min-width:720px}
th{text-align:left}
td,th{vertical-align:top}
small{display:block;color:var(--color-muted);margin-top:var(--space-2)}
</style>
