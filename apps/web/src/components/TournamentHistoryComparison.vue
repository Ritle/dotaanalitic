<script setup lang="ts">
import {computed} from 'vue';
import type {TournamentHistoryComparison} from '@dota/contracts';
import {dateLabel} from '../catalog';

const props=defineProps<{comparison:TournamentHistoryComparison;editable?:boolean;editorOpen?:boolean;editorLoading?:boolean}>();
const emit=defineEmits<{edit:[]}>();
const matched=computed(()=>props.comparison.registration.filter(p=>p.status==='played'));
const unverified=computed(()=>props.comparison.registration.filter(p=>p.status==='unverified').length);
const absent=computed(()=>props.comparison.registration.filter(p=>p.status==='absent').length);
const matchedAccounts=computed(()=>new Set(matched.value.map(p=>p.accountId)));
const statusText={
 played:'Играл на карте',
 absent:'Аккаунта нет на карте',
 unverified:'Аккаунт требует проверки'
};
</script>

<template>
 <details class="comparison">
  <summary>
   Сверка с pro-картой · {{matched.length}} из 5 совпали
   <span v-if="absent" class="warning"> · Нет на карте {{absent}}</span>
   <span v-if="unverified" class="warning"> · Проверить аккаунты {{unverified}}</span>
  </summary>
  <p>
   {{comparison.teamName}} · {{comparison.side==='radiant'?'Radiant':'Dire'}} · {{dateLabel(comparison.startedAt)}} ·
   <a :href="'https://www.opendota.com/matches/'+comparison.mapId" target="_blank" rel="noopener noreferrer">Карта {{comparison.mapId}}</a>
  </p>
  <button v-if="editable" type="button" :aria-expanded="editorOpen" :disabled="editorLoading" @click="emit('edit')">
   {{editorLoading?'Загружаем пятёрку…':editorOpen?'Свернуть редактор':'Изменить пятёрку'}}
  </button>
  <div class="lineups">
   <section>
    <h3>Заявка PandaScore</h3>
    <ul>
     <li v-for="p in comparison.registration" :key="p.providerPlayerId">
      {{p.name??'Игрок '+p.providerPlayerId}}<span v-if="p.accountId"> · {{p.accountId}}</span>
      <small :class="{warning:p.status!=='played'}">{{statusText[p.status]}}</small>
     </li>
    </ul>
   </section>
   <section>
    <h3>Сыграли на карте</h3>
    <ul>
     <li v-for="p in comparison.mapPlayers" :key="p.accountId">
      {{p.name??'Аккаунт'}} · {{p.accountId}}
      <small v-if="!matchedAccounts.has(p.accountId)">Нет подтверждённой связи с заявкой</small>
     </li>
    </ul>
   </section>
  </div>
 </details>
</template>

<style scoped>
.comparison{margin-block:var(--space-3);overflow-wrap:anywhere}
.lineups{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(13rem,100%),1fr));gap:var(--space-3)}
.lineups h3{font-size:1rem;margin:0}
.lineups ul{padding-inline-start:var(--space-4)}
.lineups li{margin-block:var(--space-2)}
small{display:block;color:var(--color-muted)}
.warning,small.warning{color:var(--color-warning)}
</style>
