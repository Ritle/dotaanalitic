<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { Dl31JournalStatusSchema } from '../../../api/src/modules/scenarios/dl31-journal-contract';
import { readCatalog } from '../catalog';

const open = ref(false);
const path = 'draft-lab/h2-assessment';
const { data, isFetching, isError, refetch } = useQuery({
  queryKey: ['draft-lab', 'dl31-journal'],
  queryFn: ({ signal }) => readCatalog(path, Dl31JournalStatusSchema, signal),
  enabled: open,
  retry: false,
});
const messages = {
  schema_required: 'Для журнала нужно обновить базу сервиса.',
  registration_required: 'Турнир ещё не зарегистрирован для независимой проверки.',
  assessment_not_due: 'Турнир зарегистрирован. Ожидается срок оценки.',
  assessment_due: 'Срок оценки наступил. Расчёт ещё не зарезервирован.',
  assessment_reserved: 'Расчёт зарезервирован.',
  assessment_started_result_unknown: 'Старт расчёта записан. Отчёт пока отсутствует.',
  assessment_result_saved: 'Отчёт сохранён. Итог недоступен.',
};
const outcomes = {
  insufficient: 'Недостаточно данных для оценки.',
  negative: 'Кандидат не прошёл критерии оценки.',
  positive: 'Критерии оценки выполнены. Отчёт не активирует модель.',
  positive_synthetic_only: 'Критерии выполнены на тестовых данных.',
};
const assessment = computed(() => data.value?.result?.assessment);
const metricMessages = {
  log_loss_h1: 'Не подтверждено улучшение по log loss относительно предматчевой модели H1.',
  log_loss_h0: 'Ошибка по log loss не ниже, чем у базовой модели H0.',
  brier: 'Ошибка вероятностей по Brier выше, чем у одной или обеих базовых моделей.',
  calibration: 'Отклонение прогнозных вероятностей от наблюдаемых частот выше допустимого по ECE.',
};
const percent = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 1 });
const coverageText = computed(() => {
  const counts = assessment.value?.coverage;
  if (!counts) return null;
  const value = counts.pairedMaps / counts.verifiedProDenominator;
  const fraction = value < 0.8 && Math.round(value * 1000) >= 800 ? 'менее 80 %' : percent.format(value);
  return `Парное покрытие — ${counts.pairedMaps} из ${counts.verifiedProDenominator} карт (${fraction}).`;
});
const shortfallText = computed(() => {
  const shortfall = assessment.value?.sampleShortfall;
  if (!shortfall) return null;
  return ([['Карты', shortfall.maps], ['Серии', shortfall.series]] as const)
    .map(([label, count]) => count ? `${label} — ${count.actual} из ${count.minimum}, не хватает ${count.minimum - count.actual}.` : '')
    .filter(Boolean).join(' ');
});
const formatMoscow = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow',
});
const moscow = (date: string) => formatMoscow.format(new Date(date)) + ' МСК';
</script>

<template>
  <details class="dl31-journal" @toggle="open = ($event.currentTarget as HTMLDetailsElement).open">
    <summary>Проверка модели H2 · DreamLeague 31</summary>
    <p v-if="isError" role="alert">Не удалось прочитать журнал H2.</p>
    <template v-else-if="data">
      <p role="status">{{ assessment ? outcomes[assessment.status] : messages[data.status] }}</p>
      <p v-if="data.status === 'assessment_not_due'" class="hint">Оценка доступна с {{ moscow(data.assessmentAt) }}</p>
      <template v-if="data.result">
        <p v-if="assessment?.inventoryOrBudgetBlocked" class="hint">
          Парное покрытие не рассчитано. Отчёт указывает на неполный реестр карт или превышение лимита оценивания.
        </p>
        <p v-else-if="coverageText || assessment?.coverageBelowMinimum" class="hint">
          {{ coverageText }}
          {{ assessment?.coverageBelowMinimum ? 'Для оценки нужно не менее 80 % парного покрытия.' : '' }}
        </p>
        <p v-if="shortfallText" class="hint">{{ shortfallText }}</p>
        <p v-if="assessment?.outcomesBelowMinimum" class="hint">
          В парной выборке меньше 10 побед хотя бы одной стороны. Для оценки нужно не менее 10 побед каждой стороны.
        </p>
        <ul v-if="assessment?.status === 'negative' && assessment.metricFailures?.length" class="hint" aria-label="Причины отказа по качеству">
          <li v-for="reason in assessment.metricFailures" :key="reason">{{ metricMessages[reason] }}</li>
        </ul>
        <p class="hint">
          {{ data.result.syntheticOnly ? 'Тестовый отчёт' : 'Исследовательский отчёт' }} · {{ moscow(data.result.savedAt) }}
        </p>
        <a :href="`/api/v1/${path}/${data.result.runId}/report`" download>Скачать отчёт JSON</a>
        <p class="hint hash">SHA-256 {{ data.result.sha256 }}</p>
      </template>
    </template>
    <p v-if="isFetching" role="status">Читаем журнал…</p>
    <button v-else type="button" @click="refetch()">Обновить статус</button>
  </details>
</template>

<style scoped>
.dl31-journal { margin-block: 16px; }
.hash { overflow-wrap: anywhere; }
</style>
