<script setup lang="ts">
import {computed} from 'vue';
import type {AccountFivePreparation} from '../../../api/src/modules/upcoming/account-five-contract';
import {dateLabel} from '../catalog';
import {roleName} from '../role-suggestions';
const props=defineProps<{preparation:AccountFivePreparation}>();
const rows=computed(()=>props.preparation.roles?.map(r=>({...r,name:props.preparation.players.find(p=>p.accountId===r.accountId)!.name,
 evidence:props.preparation.report?.players.find(p=>p.accountId===r.accountId)})).sort((a,b)=>a.rolePos-b.rolePos));
const labels:Record<string,string>={roles_missing:'Однозначных ролей пока нет. Сервер продолжает проверку; при необходимости их можно назначить в матче.',
 entrant_overlap:'Аккаунт выбран у нескольких участников. Проверьте пятёрки.',saved_five_changed:'Заявка турнира изменилась. Сверьте сохранённую пятёрку.',
 source_stale:'Заявка устарела. Обновите заявки для проверки готовности.',source_receipt_missing:'Ожидаем свежую заявку на VPS.',
 source_receipt_mismatch:'Источник заявки не удалось проверить.',team_not_in_roster:'Команды нет в текущей заявке.',
 account_five_changed:'Состав изменился во время проверки. Обновите список.',account_five_invalid:'Не удалось проверить сохранённую пятёрку.'};
</script>
<template>
 <section aria-label="Готовность выбранной пятёрки" class="account-readiness">
  <strong :class="preparation.status==='ready'?'success':'warning'">{{preparation.basis==='statistical'?'✓ Пятёрка и роли готовы автоматически':preparation.basis==='owner'?'✓ Роли пятёрки подтверждены владельцем':'Пятёрка сохранена · требуется проверка'}}</strong>
  <p v-if="preparation.basis==='statistical'" class="hint">Роли определены по частоте в профессиональных картах. Повторное подтверждение для сравнения не требуется.</p>
  <p v-for="reason in preparation.reasons" :key="reason" class="warning">{{labels[reason]??'Проверьте актуальную заявку команды.'}}</p>
  <dl v-if="rows" class="role-rows">
   <div v-for="row in rows" :key="row.accountId">
    <dt>{{roleName(row.rolePos)}}</dt><dd>{{row.name}}<span v-if="row.evidence" class="hint"> · {{row.evidence.topCount}} из {{row.evidence.n}} карт</span></dd>
   </div>
  </dl>
  <p v-else>{{preparation.players.map(p=>p.name).join(' · ')}}</p>
  <p class="hint">Проверено {{dateLabel(preparation.checkedAt)}}<template v-if="preparation.report"> · STRATZ · {{dateLabel(preparation.report.fromAt)}} — {{dateLabel(preparation.report.checkedAt)}}</template></p>
 </section>
</template>
<style scoped>
.success{color:var(--color-success)}.role-rows{margin-block:var(--space-3)}
.role-rows div{display:grid;grid-template-columns:8rem minmax(0,1fr);gap:var(--space-2);margin-block:var(--space-1)}
dt{color:var(--color-muted)}dd{margin:0;overflow-wrap:anywhere}
</style>
