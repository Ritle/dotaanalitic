<script setup lang="ts">
import {computed,reactive,ref,watch} from 'vue';
import {useRoute,useRouter} from 'vue-router';
import {useQuery} from '@tanstack/vue-query';
import {CompareRequestSchema,CompareResponseSchema,type CompareRequest} from '@dota/contracts';
import {readCatalog,dateLabel} from '../catalog';
import {ownerAuth} from '../auth';
import CompareStat from '../components/CompareStat.vue';
import CompareQualifierMaps from '../components/CompareQualifierMaps.vue';
import CatalogPicker from '../components/CatalogPicker.vue';
import RoleSelect from '../components/RoleSelect.vue';
import ReportEntityLabel from '../components/ReportEntityLabel.vue';
import HistoricalMapLineups from '../components/HistoricalMapLineups.vue';
import CompareOpponents from '../components/CompareOpponents.vue';
import ContextPicker from '../components/ContextPicker.vue';
import ContextFilterLabel from '../components/ContextFilterLabel.vue';
import {swapLineupRole,lineupForRequest,roleName} from '../role-suggestions';
const route=useRoute(),router=useRouter(),teamA=ref(typeof route.query.teamA==='string'?route.query.teamA:''),teamB=ref(typeof route.query.teamB==='string'?route.query.teamB:'');
const five=()=>Array.from({length:5},(_,i)=>({playerId:'',rolePos:i+1,isStandin:false}));
const a=ref(five()),b=ref(five()),from=ref(''),cutoff=ref(''),patch=ref(''),league=ref(''),validation=ref(''),applied=ref<CompareRequest|null>(null);
const labels=reactive<Record<string,string>>({});
const excludedPlayers=(current:ReturnType<typeof five>[number])=>[...a.value,...b.value].filter(p=>p!==current&&p.playerId).map(p=>p.playerId);
function changeRole(slot:string,from:number,to:number){const rows=swapLineupRole(slot==='A'?a.value:b.value,from,to);if(rows){if(slot==='A')a.value=rows;else b.value=rows;}}
watch([teamA,teamB,a,b,from,cutoff,patch,league],()=>{applied.value=null;validation.value='';},{deep:true});
const {data,isFetching,isError,error,refetch}=useQuery({queryKey:computed(()=>['compare',applied.value]),enabled:computed(()=>!!ownerAuth.value&&applied.value!==null),
  queryFn:({signal})=>readCatalog('teams/compare',CompareResponseSchema,signal,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value!.csrfToken},body:JSON.stringify(applied.value)})});
const report=computed(()=>applied.value&&data.value?.status!=='unavailable'?data.value:null);
const columns=computed(()=>report.value?[{slot:'A',team:report.value.teamA},{slot:'B',team:report.value.teamB}]:[]);
const number=(n:number|null)=>n===null?'неизвестно':new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1}).format(n);
async function submit(){
  try{
    const time=(s:string)=>s?new Date(s+'Z').toISOString():undefined,players=(rows:ReturnType<typeof five>)=>lineupForRequest(rows).map(p=>({...p,playerId:p.playerId.trim()||null}));
    const result=CompareRequestSchema.safeParse({teamAId:teamA.value.trim(),teamBId:teamB.value.trim(),lineupA:players(a.value),lineupB:players(b.value),
      fromAt:time(from.value),cutoffAt:time(cutoff.value),patchId:patch.value.trim()||undefined,leagueId:league.value.trim()||undefined});
    if(!result.success)throw new Error('invalid_compare_input');validation.value='';
    if(JSON.stringify(applied.value)===JSON.stringify(result.data)){void refetch();return;}
    applied.value=result.data;await router.replace({path:'/compare',query:{teamA:result.data.teamAId,teamB:result.data.teamBId}});
  }catch{validation.value='Выберите две разные команды, разных игроков, роли 1–5 и корректный период UTC. Неизвестных игроков можно оставить незаполненными.';}
}
</script>
<template>
  <section class="panel" aria-labelledby="compare-title">
    <RouterLink to="/">← К справочникам</RouterLink><p class="eyebrow">Две команды · одна карта</p><h2 id="compare-title">Сравнение команд</h2>
    <p>История организаций, выбранных пятёрок и личные встречи считаются отдельно. A/B не означают Radiant/Dire.</p>
    <form @submit.prevent="submit">
      <div class="compare-columns"><fieldset v-for="slot in ['A','B']" :key="slot"><legend>Команда {{slot}}</legend>
        <CatalogPicker :model-value="slot==='A'?teamA:teamB" kind="teams" :label="`Команда ${slot}: поиск по названию`" :selected-label="labels['team:'+(slot==='A'?teamA:teamB)]" :excluded-ids="[slot==='A'?teamB:teamA]"
          @update:model-value="value=>{if(slot==='A')teamA=value;else teamB=value;}" @selected="p=>labels['team:'+p.id]=p.name" />
        <div v-for="(member,index) in (slot==='A'?a:b)" :key="index" class="roster-row" :data-player-card="`${slot}:${index+1}`">
          <CatalogPicker class="player-picker" v-model="member.playerId" kind="players" compact :label="`${slot}: игрок ${index+1}`" :selected-label="labels['player:'+member.playerId]" :excluded-ids="excludedPlayers(member)" @selected="p=>labels['player:'+p.id]=p.name" />
          <RoleSelect :model-value="member.rolePos" :label="`${slot}: роль игрока ${index+1}`" @update:model-value="role=>changeRole(slot,member.rolePos,role)" />
          <label class="check-label"><input v-model="member.isStandin" type="checkbox" :aria-label="`${slot}: замена игрока ${index+1}`" /> Stand-in</label>
        </div>
      </fieldset></div>
      <p class="hint">Найдите команды и игроков по имени и выберите запись из списка. Выбор занятой роли меняет назначения ролей у двух игроков. Карточки остаются на месте; в составе всегда по одной роли 1–5. Сценарий не сохраняется.</p>
      <div class="map-filters compare-filters"><label>Начало истории, UTC<input v-model="from" type="datetime-local" aria-label="Сравнение: начало UTC" /></label>
        <label>Срез истории, UTC<input v-model="cutoff" type="datetime-local" aria-label="Сравнение: срез UTC" /></label>
        <ContextPicker v-model="patch" kind="patches" label="Сравнение: патч" id-label="Сравнение: ID патча" />
        <ContextPicker v-model="league" kind="leagues" label="Сравнение: турнир" id-label="Сравнение: ID лиги" /></div>
      <p class="hint">Без дат: последние 90 дней до запроса. Начало карты строго раньше среза, карта должна завершиться к нему. Сырые показатели не взвешены.</p>
      <p v-if="validation" class="error" role="alert">{{validation}}</p><button type="submit" :disabled="isFetching">{{isFetching?'Сравнение…':'Сравнить команды'}}</button>
    </form>
    <p v-if="applied&&isFetching" role="status">Читаем историю команд…</p>
    <div v-if="applied&&isError" role="alert"><p class="error">{{error?.message}}</p><button @click="refetch()">Повторить сравнение</button></div>
    <p v-if="applied&&data?.status==='unavailable'" class="warning" role="status">{{data.message}}</p>
  </section>
  <section v-if="report" class="panel" aria-label="Результат сравнения">
    <p v-if="report.accountLinks?.length">Подтверждённые дополнительные Steam32 в истории пятёрок · {{report.accountLinks.map(l=>l.accountId).join(', ')}}</p>
    <div>Период: {{dateLabel(report.fromAt)}} → {{dateLabel(report.cutoffAt)}}. Патч-фильтр: <ContextFilterLabel kind="patches" :id="report.input.patchId" />; турнир: <ContextFilterLabel kind="leagues" :id="report.input.leagueId" />.</div>
    <div>Срез БД: {{dateLabel(report.snapshotAt)}} · источник: локальные pro-карты. Патч на дату среза: <ContextFilterLabel kind="patches" :id="report.currentPatchId" empty-label="не подтверждён" />.</div>
    <p class="warning">Победы организации не означают силу нынешней пятёрки. Малое N не гарантирует надёжности. Вероятность победы недоступна.</p>
    <p class="hint">Проценты ниже — наблюдаемый win rate, рядом указан N. Таблицы можно прокручивать вбок.</p>
    <div class="table-scroll"><table aria-label="Показатели двух команд" class="compare-table"><thead><tr><th>Выборка</th><th v-for="col in columns" :key="col.slot">{{col.slot}} · <ReportEntityLabel kind="teams" :id="col.team.organizationId" :name="col.team.name" /></th></tr></thead><tbody>
      <tr><th>Организация · весь период</th><td v-for="col in columns" :key="col.slot">
        <CompareStat :stats="col.team.organization" />
        <p v-if="col.team.historyOrganization" class="hint">История организации взята из OpenDota · {{col.team.historyOrganization.name}} #{{col.team.historyOrganization.externalTeamId}}</p>
      </td></tr>
      <tr><th>Закрытые квалификации</th><td v-for="col in columns" :key="col.slot"><CompareQualifierMaps :maps="col.team.closedQualifierMaps" /></td></tr>
      <tr><th>Организация · последние 20 карт периода</th><td v-for="col in columns" :key="col.slot"><CompareStat :stats="col.team.recent" /></td></tr>
      <tr><th>Организация · патч на дату среза</th><td v-for="col in columns" :key="col.slot"><CompareStat :stats="col.team.currentPatch" /></td></tr>
      <tr><th>Организация · Radiant</th><td v-for="col in columns" :key="col.slot"><CompareStat :stats="col.team.sides.radiant" /></td></tr>
      <tr><th>Организация · Dire</th><td v-for="col in columns" :key="col.slot"><CompareStat :stats="col.team.sides.dire" /></td></tr>
      <tr><th>Выбранная пятёрка · эта организация</th><td v-for="col in columns" :key="col.slot"><CompareStat :stats="col.team.selectedFiveOrganization" /></td></tr>
      <tr><th>Выбранная пятёрка · любые организации</th><td v-for="col in columns" :key="col.slot"><CompareStat :stats="col.team.cohesion.actual.exactFive" /></td></tr>
      <tr><th>Свежесть данных организации</th><td v-for="col in columns" :key="col.slot">{{dateLabel(col.team.organization.dataUpdatedAt)}}</td></tr>
    </tbody></table></div>
    <div class="compare-columns"><article v-for="col in columns" :key="col.slot"><h3>{{col.slot}} · Сила соперников и состав</h3>
      <p v-if="col.team.strength.status==='unavailable'" class="warning">{{col.team.strength.message}}</p>
      <template v-else><p>Средний Elo соперников перед картой: {{number(col.team.strength.summary.meanOpponentRatingBefore)}} · rated N = {{col.team.strength.summary.ratedMaps}}.</p>
        <p class="hint">Экспериментальный chronological Elo, не официальный ранг. Отдельная выборка последних 20 карт периода без patch/league-фильтра; глобальная ранняя история сохранена. Соперников с предыдущей историей: {{col.team.strength.coverage.opponentPriorMaps}}.</p></template>
      <p>Личности выбранной пятёрки: {{col.team.cohesion.actual.fingerprint?'все пять подтверждены по имеющимся данным':'подтверждены не полностью'}}. За последние 90 дней в пределах фильтров: N = {{col.team.cohesion.actual.exactFive.recentMaps??'неизвестно'}}.</p>
      <p>Смена состава в последних {{col.team.cohesion.churn.maps}} картах: {{col.team.cohesion.churn.changedTransitions??'неизвестно'}} переходов; известных {{col.team.cohesion.churn.knownTransitions}}.</p>
      <details><summary>{{col.slot}} · 10 пар и личная история</summary>
        <p class="hint">Ники могут совпадать. Проверьте аккаунт по ссылке или раскройте данные записи; подписи не объединяют истории игроков.</p>
        <div class="table-scroll"><table class="roster-table"><thead><tr><th>Пара игроков</th><th>N / победы · любые организации</th></tr></thead><tbody><tr v-for="(pair,i) in col.team.cohesion.actual.pairs" :key="i"><td><template v-for="(id,j) in pair.playerIds" :key="j"><span v-if="j"> + </span><ReportEntityLabel kind="players" :id="id" :name="labels['player:'+id]" /></template></td><td>{{pair.nRaw??'неизвестно'}} / {{pair.wins??'неизвестно'}}</td></tr></tbody></table></div>
        <div v-for="p in col.team.cohesion.actual.players" :key="p.rolePos"><ReportEntityLabel kind="players" :id="p.playerId" :name="labels['player:'+p.playerId]" /> · выбранная роль {{p.rolePos}} · {{roleName(p.rolePos)}} · pro N {{p.nRaw??'неизвестно'}} · роль подтверждена {{p.confirmedRoleMaps??'неизвестно'}} / совпадает {{p.selectedRoleMaps??'неизвестно'}} <span v-if="p.isStandin">· Stand-in</span></div></details>
      <CompareOpponents :key="col.slot+':'+report.snapshotAt" :slot="col.slot" :opponents="col.team.opponents" />
    </article></div>
    <h3>Личные встречи</h3><div class="summary-grid" role="group" aria-label="H2H двух организаций"><p><span>Эти организации · победы A</span><CompareStat :stats="report.h2h.organizations" /></p><p><span>Обе выбранные пятёрки · победы A</span><CompareStat :stats="report.h2h.selectedFives" /></p></div>
    <p class="hint">Только реальные карты между выбранными организациями; одна карта учитывается один раз. Показано до100 строк, итоговые N включают всё окно. Неполных исторических пар пятёрок: {{report.coverage.h2hIncompleteFives}}. Скрыто строк: {{report.h2h.omittedMaps}}. Раскройте состав нужной карты для просмотра участников.</p>
    <p v-if="!report.h2h.organizations.nRaw">Нет наблюдаемых профессиональных личных встреч за этот период.</p>
    <div v-else class="table-scroll"><table aria-label="Карты H2H" class="compare-h2h"><thead><tr><th>Карта / UTC</th><th>A / B</th><th>Победитель</th><th>Фактические пятёрки</th><th>Обе выбранные пятёрки</th></tr></thead><tbody><tr v-for="m in report.h2h.maps" :key="m.matchId"><td>{{m.matchId}}<br />{{dateLabel(m.startedAt)}}</td><td>{{m.teamASide==='radiant'?'Radiant / Dire':'Dire / Radiant'}}</td><td>{{m.won?'A':'B'}}</td><td><HistoricalMapLineups :key="m.matchId+':'+report.snapshotAt" :match-id="m.matchId" :lineup-a="m.teamAPlayerIds" :lineup-b="m.teamBPlayerIds" :team-a-name="report.teamA.name" :team-b-name="report.teamB.name" /></td><td>{{m.matchesSelectedFives===null?'неизвестно':m.matchesSelectedFives?'совпадают':'отличаются'}}</td></tr></tbody></table></div>
    <details><summary>Покрытие и источники сравнения</summary><p>Кандидатов {{report.coverage.candidates}}; pro неизвестен {{report.coverage.unknownPro}}; непрофессиональных {{report.coverage.nonPro}}; конфликтных {{report.coverage.conflict}}; незавершённых {{report.coverage.unfinished}}; без одной из организаций {{report.coverage.unattributedOrganizationMaps}}.</p>
      <p>Текущая ретроспективная evidence не доказывает историческую известность состава. Неполные identities/патчи/серии раскрыты в provenance; unknown не равен0.</p>
      <p v-for="m in report.h2h.maps" :key="m.matchId">{{m.matchId}} · {{m.source}} · ревизия {{m.dataRevision}} · sync {{dateLabel(m.syncedAt)}} · fetch {{dateLabel(m.sourceFetchedAt)}}</p></details>
  </section>
</template>
<style scoped>.roster-row{display:block;padding:var(--space-3);margin-block:var(--space-4);border:1px solid var(--color-border);border-radius:var(--radius-sm)}</style>
