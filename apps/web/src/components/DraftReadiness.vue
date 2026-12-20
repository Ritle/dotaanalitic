<script setup lang="ts">
import {computed} from 'vue';
import {skipToken,useQuery} from '@tanstack/vue-query';
import type {DraftAssessment,DraftInput,ScenarioSnapshot} from '@dota/contracts';
import type {DraftCaptureSavedSchema} from '../../../api/src/modules/scenarios/draft-capture-contract';
import type {DraftHistorySummarySchema} from '../../../api/src/modules/scenarios/draft-history-summary-contract';
import type {ShadowSummarySchema} from '../../../api/src/modules/scenarios/draft-shadow-contract';
import {draftPreparationSteps,type DraftStepAction} from '../draft-readiness';
const props=defineProps<{teamsSelected:boolean;playerCount:number;mapReady:boolean;mapMode:boolean;title:string;
 draft:DraftInput;dirty:boolean;saved:ScenarioSnapshot|null;assessment?:DraftAssessment|null;fromLive?:boolean}>();
const emit=defineEmits<{action:[action:DraftStepAction]}>();
// Disabled observers only subscribe to validated data already fetched by the
// existing capture/history/shadow components. They never start requests.
const capture=useQuery<ReturnType<typeof DraftCaptureSavedSchema.parse>|null>({
 queryKey:computed(()=>['draft-capture',props.saved?.id??'',props.saved?.revision??0]),queryFn:skipToken});
const history=useQuery<ReturnType<typeof DraftHistorySummarySchema.parse>>({
 queryKey:computed(()=>['draft-history-summary',capture.data.value?.id??'']),queryFn:skipToken});
const shadow=useQuery<ReturnType<typeof ShadowSummarySchema.parse>>({
 queryKey:computed(()=>['draft-shadow-summary',capture.data.value?.id??'']),queryFn:skipToken});
const reading=computed(()=>capture.isFetching.value||history.isFetching.value||shadow.isFetching.value);
const steps=computed(()=>draftPreparationSteps({...props,saved:props.saved!==null,
 reasons:[...capture.data.value?.snapshot.reasons??[],...history.data.value?.reasons??[],...shadow.data.value?.reasons??[]],
 readingEvidence:reading.value,evidenceReadFailed:capture.isError.value||history.isError.value||shadow.isError.value,
 captureMissing:capture.isSuccess.value&&capture.data.value===null,
 shadowPending:['missing','awaiting_receipt'].includes(shadow.data.value?.status??'')}));
const actionLabel:Record<DraftStepAction,string>={settings:'Открыть параметры',heroes:'Выбрать героев',check:'Проверить героев',
 save:'Перейти к сохранению',details:'Открыть подробности',research:'Перейти к завершению записи',lineups:'Составы и история команд',meeting:'Вернуться к встречам'};
const kindLabel={input:'Данные',source:'Источники',service:'Сервис'};
</script>
<template>
 <section class="draft-readiness" aria-label="Статус прогноза после драфта">
  <strong>Прогноз после драфта</strong>
  <div aria-label="Подготовка расчёта" role="region">
   <h4>Что осталось подготовить</h4>
   <p v-if="saved&&!dirty&&capture.data.value" class="hint">Ограничения снимка показаны на момент сохранения редакции {{saved.revision}}.</p>
   <ul v-if="steps.length"><li v-for="step in steps" :key="step.key" :data-draft-step="step.key">
    <span class="hint">{{kindLabel[step.kind]}} · </span>{{step.text}}
    <RouterLink v-if="step.action==='lineups'" to="/tournament-rosters">{{actionLabel.lineups}} →</RouterLink>
    <RouterLink v-else-if="step.action==='meeting'" :to="fromLive?'/live':'/upcoming'">{{actionLabel.meeting}} →</RouterLink>
    <button v-else-if="step.action" type="button" class="step-action" @click="emit('action',step.action)">{{actionLabel[step.action]}}</button>
   </li></ul>
   <p v-else class="hint">В редакторе нет незавершённых действий. Аккаунты и история проверяются в сохранённом снимке.</p>
   <p v-if="reading&&!dirty" class="hint" role="status">Читаем сохранённые проверки…</p>
  </div>
  <p class="hint"><strong>Допуск модели</strong><br />Модель ещё не прошла независимую проверку. Вероятность победы после драфта не публикуется.</p>
 </section>
</template>
<style scoped>
.draft-readiness{border-top:1px solid var(--color-border);margin-top:12px;padding-top:12px;overflow-wrap:anywhere;font-size:13px}
h4{margin:8px 0;font-size:13px}ul{margin:8px 0;padding-left:18px}li{margin-block:8px}li>a{display:block}
.step-action{display:block;width:auto!important;min-height:32px;margin-top:4px!important;padding:4px 8px;font-size:12px}
</style>
