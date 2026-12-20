<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import { PredictionModesSchema } from '../../../../packages/contracts/src/prediction-modes';
import { readCatalog, dateLabel } from '../catalog';
const readiness = useQuery({ queryKey: ['prediction-modes'], retry:false, queryFn: async ({ signal }) => {
  try { return await readCatalog('models/modes', PredictionModesSchema, signal); }
  catch { throw new Error('Не удалось проверить доступность прогнозов. Повторите проверку.'); }
} });
</script>
<template>
  <section class="panel model-readiness" aria-label="Статус моделей">
    <div class="account-row"><h2>Статус моделей</h2>
      <button type="button" :disabled="readiness.isFetching.value" @click="readiness.refetch()">Обновить статус моделей</button></div>
    <p v-if="readiness.isFetching.value || readiness.isPending.value" role="status">Проверяем доступность прогнозов…</p>
    <p v-else-if="readiness.error.value" role="alert" class="error">{{readiness.error.value.message}}</p>
    <template v-else-if="readiness.data.value">
      <section aria-label="Прогноз серии">
        <h3>До драфта · вся серия</h3>
        <p>Победитель встречи {{readiness.data.value.series.bestOf.map(n=>'BO'+n).join(' / ')}} по выбранным пятёркам.</p>
        <p role="status"><strong>Прогноз серии пока недоступен.</strong> Модель победителя встречи ещё не прошла независимую проверку на целых сериях.</p>
        <RouterLink to="/upcoming">Выбрать будущий матч →</RouterLink>
      </section>
      <section aria-label="Draft Lab">
        <h3>Draft Lab · одна карта после драфта</h3>
        <p>Победитель конкретной карты с учётом пятёрок и {{readiness.data.value.postDraft.requiredDistinctHeroes}} разных выбранных героев.</p>
        <p role="status"><strong>Прогноз карты пока недоступен.</strong> Модель после драфта ещё не допущена к выдаче прогнозов. Подготовка и сохранение драфта доступны.</p>
        <p><RouterLink to="/live">Открыть Draft Lab из Live →</RouterLink></p>
        <RouterLink to="/scenarios">Сохранённые драфты →</RouterLink>
      </section>
      <p class="hint">Проверено: {{dateLabel(readiness.data.value.checkedAt)}}</p>
    </template>
    <p class="hint">Показана доступность прогнозов в установленной версии сервиса. Для выбранного матча отдельно проверяются составы, история игроков и данные карты. Исследовательские расчёты не означают, что модель допущена к выдаче прогнозов.</p>
  </section>
</template>
<style scoped>
.model-readiness{margin-block:var(--space-6)}section[aria-label="Draft Lab"]{margin-top:var(--space-6)}
</style>
