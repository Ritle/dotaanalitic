<script setup lang="ts">
import {onBeforeUnmount,ref} from 'vue';
import {SeriesJournalResultSchema,type SeriesJournalResult} from '../../../../packages/contracts/dist/series/journal.js';
import {accountAccess} from '../auth';
import {useQueryClient} from '@tanstack/vue-query';
import SeriesScoreSummary from './SeriesScoreSummary.vue';
import SeriesDecisionHistory from './SeriesDecisionHistory.vue';
import {refreshSeriesResult} from '../journal';

const props=defineProps<{matchId:string;result?:SeriesJournalResult}>();
const emit=defineEmits<{updated:[]}>();
const busy=ref(false),failed=ref(false);
const abort=new AbortController();
const cache=useQueryClient();
onBeforeUnmount(()=>abort.abort());
async function check() {
  if(busy.value) return;
  busy.value=true;
  failed.value=false;
  try {
    await refreshSeriesResult(props.matchId,SeriesJournalResultSchema,abort.signal);
    emit('updated');
    void cache.invalidateQueries({queryKey:['series-result-history',props.matchId]});
  } catch {
    if(!abort.signal.aborted) failed.value=true;
  } finally {
    busy.value=false;
  }
}
</script>

<template>
  <div aria-live="polite" aria-atomic="true">
    <SeriesScoreSummary :result="result"/>
  </div>
  <button v-if="accountAccess?.role==='owner'" :disabled="busy" @click="check">{{ busy?'Проверяем…':'Проверить счёт' }}</button>
  <span v-if="failed" role="alert">Не удалось обновить счёт. Попробуйте позже.</span>
  <SeriesDecisionHistory :match-id="matchId"/>
</template>

<style scoped>
span{display:block}
button{margin-top:var(--space-2)}
</style>
