<script setup lang="ts">
import {computed,ref} from 'vue';
import {useQuery} from '@tanstack/vue-query';
import {SeriesJournalHistorySchema} from '../../../../packages/contracts/dist/series/journal.js';
import {readJournal} from '../journal';
import {dateLabel} from '../catalog';

const props=defineProps<{matchId:string;asOf:string}>();
const open=ref(false);
const pages=ref<(number|null)[]>([null]);
const before=computed(()=>pages.value.at(-1)??null);
const history=useQuery({queryKey:computed(()=>['forecast-journal-series-history',props.matchId,props.asOf,before.value] as const),
  enabled:open,retry:false,queryFn:({queryKey:[,matchId,asOf,beforeRevision],signal})=>{
    const query=new URLSearchParams({asOf});
    if(beforeRevision!==null) query.set('beforeRevision',String(beforeRevision));
    return readJournal('/series/'+encodeURIComponent(matchId)+'?'+query,SeriesJournalHistorySchema,signal);
  }});
</script>

<template>
  <details @toggle="open=($event.currentTarget as HTMLDetailsElement).open">
    <summary>Версии расчёта</summary>
    <p v-if="history.isFetching.value" role="status">Загружаем версии…</p>
    <p v-if="history.error.value" role="alert">Не удалось загрузить версии.
      <button @click="history.refetch()">Повторить</button>
    </p>
    <p v-if="history.data.value?.items.length===0">Сохранённых версий нет.</p>
    <ul v-if="history.data.value?.items.length">
      <li v-for="version in history.data.value.items" :key="version.id">
        <strong>Версия {{version.revision}}</strong> · {{dateLabel(version.snapshot.checkedAt)}}
        <div>Начало по расписанию · {{dateLabel(version.snapshot.scheduledAt)}}</div>
        <div>Расписание PandaScore получено · {{dateLabel(version.snapshot.sourceFetchedAt)}}</div>
        <div>Прогноз не выдан</div>
      </li>
    </ul>
    <button v-if="pages.length>1" @click="pages=pages.slice(0,-1)">Новые версии</button>
    <button v-if="history.data.value?.nextBeforeRevision" @click="pages=[...pages,history.data.value.nextBeforeRevision]">Ранние версии</button>
  </details>
</template>

<style scoped>
summary{cursor:pointer;min-height:32px}
ul{padding-inline-start:var(--space-4)}
li+li{margin-top:var(--space-3)}
</style>
