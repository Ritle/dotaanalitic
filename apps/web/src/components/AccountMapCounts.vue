<script setup lang="ts">
import {computed} from 'vue';
import type {AccountEvidence,AccountReviewTarget} from '../../../api/src/modules/upcoming/account-evidence-contract';

const props=defineProps<{evidence:AccountEvidence;id:string}>();
const emit=defineEmits<{review:[target:AccountReviewTarget]}>();
const item=computed(()=>props.evidence.items.find(p=>p.accountId===props.id));
</script>
<template>
 <div v-if="item" class="counts">
  <span v-if="item.teamMaps!==null" :class="{found:item.teamMaps>0}">
   За команду <strong>{{item.teamMaps}} из {{evidence.league.teamMaps}}</strong>
  </span>
  <span v-if="item.otherLabel&&!item.otherTeams?.length" class="warning">Под другим названием <strong>{{item.otherLabel}}</strong></span>
  <span v-if="item.proMaps!==null">{{evidence.league.maps?'Другие pro-карты':'Всего pro-карт'}} <strong>{{item.proMaps}}</strong></span>
  <span v-else class="warning">Расхождение в истории аккаунта</span>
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
.other{display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;width:100%;overflow-wrap:anywhere}
.other button{font-size:inherit;white-space:normal}
</style>
