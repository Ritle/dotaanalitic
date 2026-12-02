<script setup lang="ts">
import {computed} from 'vue';
import type {CompareReport} from '@dota/contracts';
import {dateLabel} from '../catalog';

const props=defineProps<{maps:CompareReport['teamA']['closedQualifierMaps']}>();
const wins=computed(()=>props.maps?.filter(map=>map.won).length??0);
const overlaps=computed(()=>{
  const counts=new Map<number|null,number>();
  for(const map of props.maps??[]) counts.set(map.matchingPlayers,(counts.get(map.matchingPlayers)??0)+1);
  return [...counts].sort(([a],[b])=>(b??-1)-(a??-1));
});
</script>
<template>
  <span v-if="maps === undefined">Сведения о квалификациях отсутствуют в отчёте.</span>
  <span v-else-if="maps === null">Источник истории команды не установлен.</span>
  <span v-else-if="!maps.length">Проверенных карт за выбранный период с этими фильтрами нет.</span>
  <template v-else>
    <strong>Карт {{maps.length}} · побед {{wins}} · поражений {{maps.length-wins}}</strong>
    <p v-for="[count,n] in overlaps" :key="count??'unknown'">{{count===null?'Совпадение состава неизвестно':`Совпало игроков ${count}/5`}} · карт {{n}}</p>
    <details><summary>Карты и источники</summary><ul><li v-for="map in maps" :key="map.matchId">
      <a :href="map.stageUrl">{{map.stage}}</a> · {{dateLabel(map.startedAt)}} · {{map.won?'победа':'поражение'}} ·
      <a :href="`https://www.opendota.com/matches/${map.matchId}`">{{map.matchId}}</a><br />
      {{map.source}} · получено {{dateLabel(map.fetchedAt)}}
    </li></ul></details>
  </template>
</template>
