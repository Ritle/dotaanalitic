<script setup lang="ts">
import {computed,ref} from 'vue';
import {useQuery} from '@tanstack/vue-query';
import {Bo5ArchiveSchema} from '../../../api/src/modules/live/bo5-archive-contract';
import {readCatalog,dateLabel} from '../catalog';

const open=ref(false),index=ref(0);
const {data,isPending,isError,refetch}=useQuery({
  queryKey:['draft-lab','bo5-archive'],enabled:open,retry:false,
  queryFn:({signal})=>readCatalog('draft-lab/bo5-archive',Bo5ArchiveSchema,signal)
});
const map=computed(()=>data.value?.maps[index.value]);
const covered=computed(()=>map.value?.sides.flatMap(s=>s.picks).filter(p=>p.onHero>0).length);
</script>
<template>
 <details class="panel bo5" @toggle="open=($event.target as HTMLDetailsElement).open">
  <summary>Draft Lab · архив BO5 · Team Yandex — Team Liquid</summary>
  <p v-if="isError" role="alert">Не удалось открыть архив. <button @click="refetch()">Повторить</button></p>
  <p v-else-if="isPending" role="status">Загружаем драфты…</p>
  <template v-else-if="data && map">
   <h2>{{data.event}} · финал</h2>
   <div class="maps" role="group" aria-label="Карты финала BO5">
    <button v-for="(item,i) in data.maps" :key="item.id" type="button" :aria-pressed="index===i" @click="index=i">Карта {{i+1}}</button>
   </div>
   <p aria-live="polite">Карта {{index+1}} · {{dateLabel(map.start)}} · ID {{map.id}} · У {{covered}} из 10 игроков есть карты на выбранном герое.</p>
   <p class="hint">Профессиональные карты за 90 дней до старта. Архив заканчивается {{dateLabel(data.historyThrough)}}. Пропущенные игры могут повлиять на статистику.</p>
   <div class="sides">
    <section v-for="team in map.sides" :key="team.side" :aria-label="team.team">
     <h3>{{team.team}} <small>{{team.side==='radiant'?'Radiant':'Dire'}}</small></h3>
     <table>
      <thead><tr><th>Игрок</th><th>Герой</th><th>На герое</th><th>Всего</th></tr></thead>
      <tbody><tr v-for="p in team.picks" :key="p.hero">
       <td>{{p.name??'Ник неизвестен'}}</td><td>{{p.hero}}</td>
       <td>{{p.total?p.onHero:'—'}}</td><td>{{p.total}}</td>
      </tr></tbody>
     </table>
     <p class="hint"><strong>Баны</strong> · {{team.bans.join(' · ')||'Нет данных'}}</p>
    </section>
   </div>
   <p class="hint">Прочерк означает, что за период в архиве нет карт игрока. Ноль на герое означает, что найдены игры только на других героях.</p>
   <p>Разбор завершённой карты. {{map.h2InputsReady?'Данные для H2 собраны.':'Данных для H2 недостаточно.'}} Вероятность победы не рассчитывалась.</p>
   <small>OpenDota · данные карты получены {{dateLabel(map.fetchedAt)}} · в исходном архиве {{data.historyMaps}} карт · без фильтра по патчу</small>
  </template>
 </details>
</template>
<style scoped>
.bo5{margin-block:var(--space-4)}
summary{cursor:pointer;font-weight:700;color:var(--color-accent)}
.maps{display:flex;gap:var(--space-2);flex-wrap:wrap}
.maps button[aria-pressed=false]{background:var(--color-elevated);color:var(--color-text);border:1px solid var(--color-border)}
.sides{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:var(--space-5,20px)}
.sides section{min-width:0}
h3{display:flex;align-items:baseline;justify-content:space-between}
small{font-weight:400;color:var(--color-muted)}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:8px 4px;overflow-wrap:anywhere;border-bottom:1px solid var(--color-border)}
th:nth-child(n+3),td:nth-child(n+3){text-align:right}
</style>
