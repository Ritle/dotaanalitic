<script setup lang="ts">
import {computed} from 'vue';
import {dateLabel} from '../catalog';
import type {AccountEvidence,AccountReviewTarget} from '../../../api/src/modules/upcoming/account-evidence-contract';

const props=defineProps<{evidence:AccountEvidence;id:string}>();
const emit=defineEmits<{review:[target:AccountReviewTarget]}>();
const item=computed(()=>props.evidence.items.find(p=>p.accountId===props.id));
const sources={stage:'Список лиги',recent:'Другие списки за 30 дней',archive:'Архив pro-карт'};
const multipleTeams=computed(()=>new Set(item.value?.appearances?.map(a=>a.teamId)).size>1);
</script>
<template>
 <div v-if="item" class="counts">
  <span v-if="item.teamMaps!==null" :class="{found:item.teamMaps>0}">
   За команду <strong>{{item.teamMaps}} из {{evidence.league.teamMaps}}</strong>
  </span>
  <span v-if="item.otherLabel&&!item.otherTeams?.length" class="warning">Под другим названием <strong>{{item.otherLabel}}</strong></span>
  <span v-if="item.proMaps!==null">{{evidence.league.maps?'Другие pro-карты':'Всего pro-карт'}} <strong>{{item.proMaps}}</strong></span>
  <span v-else class="warning">Расхождение в истории аккаунта</span>
  <small v-if="multipleTeams" class="warning">Под этим названием встречаются разные ID команд. Проверьте организацию.</small>
  <div v-for="group in item.appearances" :key="group.source+':'+group.leagueId+':'+group.teamId" class="appearance">
   <strong>{{sources[group.source]}} · {{group.provider==='valve'?'Valve':'OpenDota'}}</strong>
   · ID команды {{group.teamId}} · карт {{group.maps}} ·
   <a :href="'https://stratz.com/matches/'+group.mapId" target="_blank" rel="noopener noreferrer">последняя карта {{dateLabel(group.startedAt)}}</a>
   <small>Лига {{group.leagueId}} · получено {{dateLabel(group.fetchedAt)}}</small>
  </div>
  <div v-for="group in item.otherTeams" :key="group.mapId" class="other">
   <strong class="warning">{{group.name||'Без названия'}}</strong>
   <small>ID {{group.teamId}} · карт {{group.maps}}</small>
   <button type="button" :aria-label="'Проверить пятёрку '+(group.name||'без названия')+' · команда '+group.teamId+' · аккаунт '+id"
    @click="emit('review',{...group,accountId:id})">Проверить пятёрку</button>
  </div>
 </div>
</template>
<style scoped>
.counts{display:flex;flex-wrap:wrap;gap:var(--space-2);margin-block:var(--space-1);font-size:.9rem}
.counts span{padding:.2rem .5rem;border:1px solid var(--color-border);border-radius:.375rem}
.found{color:var(--color-success);font-weight:600}
.appearance{width:100%;overflow-wrap:anywhere}
.appearance small{display:block;color:var(--color-muted)}
.other{display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;width:100%;overflow-wrap:anywhere}
.other button{font-size:inherit;white-space:normal}
</style>
