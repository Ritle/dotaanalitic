<script setup lang="ts">
import {onBeforeUnmount,ref} from 'vue';
import {SeriesJournalResultSchema,type SeriesJournalResult} from '../../../../packages/contracts/dist/series/journal.js';
import {accountAccess} from '../auth';
import {dateLabel} from '../catalog';
import {refreshSeriesResult} from '../journal';

const props=defineProps<{matchId:string;result?:SeriesJournalResult}>();
const emit=defineEmits<{updated:[]}>();
const busy=ref(false),failed=ref(false);
const abort=new AbortController();
onBeforeUnmount(()=>abort.abort());
function providerNote(result:Extract<SeriesJournalResult,{state:'provider'}>) {
  const map=result.mapNumber ? `Карта ${result.mapNumber}. ` : '';
  const reasons:Record<string,string>={
    SCOPE_MAPPING_MISSING:'Нужно подтвердить соответствие турнира OpenDota.',
    TEAM_MAPPING_MISSING:'Нужно подтвердить соответствие команд OpenDota.',
    SEARCH_INCOMPLETE:'Перечень серий этой пары неполон.',
    AMBIGUOUS_SERIES:'Подходят несколько серий этих команд.',
    NO_MATCHING_SERIES:'Подходящая серия OpenDota не найдена.',
    CANDIDATE_INCOMPLETE:'Для выбора серии недостаточно сведений.',
    BINDING_CONFLICT:'Привязки встречи к серии расходятся.',
    CANDIDATE_CONFLICT:'Сведения о серии OpenDota расходятся.',
    REVIEW_INVALID:'Перечень серий требует проверки.',
    SERIES_MAP_MISSING:'Отсутствуют данные о карте в OpenDota.',
    SERIES_MAP_SET_CONFLICT:'Списки сыгранных карт расходятся.',
    SERIES_MAP_ORDER_UNVERIFIED:'Порядок карт требует проверки.',
    SERIES_MAP_TIME_CONFLICT:'Время карты требует проверки.',
    SERIES_MAP_WINNER_CONFLICT:'Источники указывают разных победителей карты.'
  };
  if(result.reason==='CANONICAL_MAPS_UNVERIFIED' && !map) return 'По данным PandaScore, pro-карты ещё не подтверждены';
  return 'Счёт PandaScore. '+map+(reasons[result.reason] ?? 'Исход pro-карты требует проверки.');
}
async function check() {
  if(busy.value) return;
  busy.value=true;
  failed.value=false;
  try {
    await refreshSeriesResult(props.matchId,SeriesJournalResultSchema,abort.signal);
    emit('updated');
  } catch {
    if(!abort.signal.aborted) failed.value=true;
  } finally {
    busy.value=false;
  }
}
</script>

<template>
  <strong v-if="result && 'scoreA' in result">{{ result.scoreA }}:{{ result.scoreB }}</strong>
  <span v-if="!result">Счёт ещё не получен</span>
  <span v-else-if="result.state==='verified'">Подтверждено по pro-картам OpenDota ({{ result.maps.length }})</span>
  <span v-else-if="result.state==='provider'">{{ providerNote(result) }}</span>
  <span v-else-if="result.state==='invalid_receipt'">Не удалось проверить сохранённый ответ источника</span>
  <span v-else-if="result.reason==='SERIES_NOT_FINISHED'">Серия ещё не завершена</span>
  <span v-else-if="result.reason==='SERIES_TECHNICAL_OR_ADVANTAGE'">Технический исход или преимущество по картам</span>
  <span v-else>Счёт требует проверки</span>
  <small v-if="result && 'fetchedAt' in result">PandaScore · {{ dateLabel(result.fetchedAt) }}</small>
  <button v-if="accountAccess?.role==='owner'" :disabled="busy" @click="check">{{ busy?'Проверяем…':'Проверить счёт' }}</button>
  <span v-if="failed" role="alert">Не удалось обновить счёт. Попробуйте позже.</span>
</template>

<style scoped>
span,small{display:block}
small{color:var(--color-muted)}
button{margin-top:var(--space-2)}
</style>
