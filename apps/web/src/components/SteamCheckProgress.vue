<script setup lang="ts">
import {computed} from 'vue';
import type {SteamProgress} from '../../../api/src/modules/catalog/lineup-templates-contract';
import {dateLabel} from '../catalog';
const props=defineProps<{progress:SteamProgress;notice?:string}>();
const rows=computed(()=>props.progress.status==='ready'?props.progress.accounts:[]);
const hits=computed(()=>rows.value.filter(a=>a.state==='matched').length);
const misses=computed(()=>rows.value.filter(a=>a.state==='no_match').length);
const done=computed(()=>hits.value+misses.value);
const labels={queued:'В очереди',checking:'В обработке',retry:'Повтор после ошибки',
 refresh:'Автоматическая перепроверка по текущей заявке',matched:'Ник совпал',no_match:'Совпадений нет'};
const pauses={day:'Суточный лимит',month:'Месячный лимит',provider:'Пауза по ответу Steam'};
</script>
<template>
 <p v-if="progress.status==='unavailable'" class="warning">Статус проверки Steam временно недоступен.</p>
 <div v-else class="steam-check">
  <div class="summary">
   <strong role="status">Steam · Проверено {{done}} из {{rows.length}}</strong>
   <progress aria-label="Проверка Steam" :value="done" :max="rows.length"/>
   <span>Ник совпал у {{hits}} · Без совпадения {{misses}}</span>
  </div>
  <p v-if="notice" role="status" class="warning">{{notice}}</p>
  <p v-else-if="done<rows.length && progress.pause" class="warning">
   {{pauses[progress.pause.reason]}}. Продолжим автоматически не раньше {{dateLabel(progress.pause.until)}}.
  </p>
  <p v-else-if="done<rows.length" class="hint">Результаты обновляются автоматически. Ваш выбор сохранится в форме.</p>
  <details>
   <summary>Статус аккаунтов · {{dateLabel(progress.asOf)}}</summary>
   <small>Совпадение ника само по себе не подтверждает аккаунт.</small>
   <ul>
    <li v-for="row in rows" :key="row.accountId">ID {{row.accountId}} · {{labels[row.state]}}<span v-if="row.at"> · {{row.state==='retry'||row.state==='refresh'?'не раньше ':''}}{{dateLabel(row.at)}}</span></li>
   </ul>
  </details>
 </div>
</template>
<style scoped>
.steam-check{margin-block:var(--space-3);border-inline-start:3px solid var(--color-border);padding-inline-start:var(--space-3)}
.summary{display:flex;align-items:center;gap:var(--space-3);flex-wrap:wrap}
progress{max-width:100%;width:9rem}
summary{cursor:pointer}
</style>
