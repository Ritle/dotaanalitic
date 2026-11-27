<script setup lang="ts">
import {computed,ref} from 'vue';
import {useQuery} from '@tanstack/vue-query';
import {Bo3DecisionHistorySchema} from '../../../../packages/contracts/dist/series/journal.js';
import {dateLabel} from '../catalog';
import {readJournal} from '../journal';
import SeriesScoreSummary from './SeriesScoreSummary.vue';

const props=defineProps<{matchId:string}>();
const open=ref(false);
const cursors=ref<(number|null)[]>([null]);
const before=computed(()=>cursors.value.at(-1)??null);
const history=useQuery({
  queryKey:computed(()=>['series-result-history',props.matchId,before.value] as const),
  enabled:open,retry:false,queryFn:({queryKey:[,id,cursor],signal})=>
    readJournal('/series/'+id+'/result/history'+(cursor===null?'':'?beforeRevision='+cursor),Bo3DecisionHistorySchema,signal)
});
</script>

<template>
  <details @toggle="open=($event.currentTarget as HTMLDetailsElement).open">
    <summary>История проверок счёта</summary>
    <p v-if="history.isFetching.value" role="status">Загружаем проверки…</p>
    <p v-else-if="history.error.value" role="alert">Не удалось загрузить проверки.
      <button @click="history.refetch()">Повторить</button>
    </p>
    <template v-else-if="history.data.value">
      <p v-if="!history.data.value.items.length">Сохранённых проверок пока нет.</p>
      <ol v-else aria-label="Сохранённые проверки">
        <li v-for="item in history.data.value.items" :key="item.revision">
          <strong>Проверка № {{item.revision}}</strong> · {{dateLabel(item.checkedAt)}}
          <SeriesScoreSummary :result="item.result"/>
        </li>
      </ol>
      <button v-if="cursors.length>1" @click="cursors=cursors.slice(0,-1)">Новые проверки</button>
      <button v-if="history.data.value.nextBeforeRevision" @click="cursors=[...cursors,history.data.value.nextBeforeRevision]">Ранние проверки</button>
    </template>
  </details>
</template>

<style scoped>
summary{cursor:pointer}
ol{list-style:none;padding:0}
li+li{margin-top:var(--space-3)}
</style>
