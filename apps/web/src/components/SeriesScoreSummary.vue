<script setup lang="ts">
import type {SeriesJournalResult} from '../../../../packages/contracts/dist/series/journal.js';
import {dateLabel} from '../catalog';
defineProps<{result?:SeriesJournalResult}>();
function providerNote(result:Extract<SeriesJournalResult,{state:'provider'}>) {
  const map=result.mapNumber ? `Карта ${result.mapNumber}. ` : '';
  const reasons:Record<string,string>={
    SCOPE_MAPPING_MISSING:'Нужно подтвердить соответствие турнира OpenDota.',
    TEAM_MAPPING_MISSING:'Нужно подтвердить соответствие команд OpenDota.',
    TEAM_MAPPING_CONFLICT:'Игровой ID команды расходится с подтверждёнными данными этой встречи. Проверьте привязку для этапа.',
    SEARCH_INCOMPLETE:'Перечень серий этой пары неполон.',
    AMBIGUOUS_SERIES:'Подходят несколько серий этих команд.',
    NO_MATCHING_SERIES:'Подходящая серия OpenDota не найдена.',
    CANDIDATE_INCOMPLETE:'Для выбора серии недостаточно сведений.',
    FIXTURE_TIME_UNKNOWN:'Не удалось сверить время начала встречи.',
    BINDING_CONFLICT:'Привязки встречи к серии расходятся.',
    CANDIDATE_CONFLICT:'Сведения о серии OpenDota расходятся.',
    REVIEW_INVALID:'Перечень серий требует проверки.',
    SERIES_MAP_MISSING:'Не хватает данных по сыгранным картам в OpenDota.',
    SERIES_MAP_SET_CONFLICT:'Списки сыгранных карт расходятся.',
    SERIES_MAP_ORDER_UNVERIFIED:'Порядок карт требует проверки.',
    SERIES_MAP_TIME_CONFLICT:'Время карты расходится между источниками.',
    CANONICAL_MAPS_UNVERIFIED:'Для сыгранных карт пока нет подтверждённых исходов.',
    SERIES_MAP_WINNER_CONFLICT:'Источники указывают разных победителей карты.'
  };
  if(result.reason==='SERIES_MAP_MISSING' && map) return map+'Нет данных в OpenDota.';
  if(result.reason==='CANONICAL_MAPS_UNVERIFIED' && map) return map+'Исход пока не подтверждён.';
  return map+(reasons[result.reason] ?? 'Причину расхождения нужно уточнить.');
}

const unresolvedNotes:Record<string,string>={
  SERIES_SOURCE_INVALID:'В ответе PandaScore не хватает данных для проверки.',
  SERIES_PARTICIPANTS_CHANGED:'Команды в ответе PandaScore отличаются от команд в журнале.',
  SERIES_FORMAT_UNSUPPORTED:'PandaScore указал другой формат встречи.',
  SERIES_NOT_FINISHED:'Серия ещё не завершена.',
  SERIES_TECHNICAL_OR_ADVANTAGE:'Технический исход или преимущество по картам.',
  SERIES_CLOCKS_UNVERIFIED:'Время начала или завершения серии требует проверки.',
  SERIES_GAME_CONFLICT:'Записи о картах серии расходятся.',
  SERIES_GAME_AFTER_DECISION:'В PandaScore есть сыгранная карта после завершения серии.',
  SERIES_MAPS_INCOMPLETE:'В PandaScore не хватает исходов сыгранных карт.',
  SERIES_MAP_CLOCKS_CONFLICT:'Время сыгранных карт требует проверки.',
  SERIES_SCORE_CONFLICT:'Итоговый счёт PandaScore расходится с исходами карт.'
};
</script>

<template>
  <strong v-if="result && 'scoreA' in result">{{ result.scoreA }}:{{ result.scoreB }}</strong>
  <span v-if="!result">Счёт ещё не получен</span>
  <span v-else-if="result.state==='verified'" class="verified">Счёт подтверждён по картам OpenDota ({{ result.maps.length }})</span>
  <template v-else-if="result.state==='provider'">
    <span class="pending">Счёт PandaScore · сверка по картам не завершена</span>
    <span>{{ providerNote(result) }}</span>
  </template>
  <span v-else-if="result.state==='invalid_receipt'" class="pending">Не удалось проверить сохранённый ответ PandaScore</span>
  <span v-else class="pending">{{ unresolvedNotes[result.reason] ?? 'Счёт требует проверки' }}</span>
  <small v-if="result && 'fetchedAt' in result">PandaScore · {{ dateLabel(result.fetchedAt) }}</small>
</template>

<style scoped>
span,small{display:block}
small{color:var(--color-muted)}
.verified{color:var(--color-success)}
.pending{color:var(--color-warning)}
</style>
