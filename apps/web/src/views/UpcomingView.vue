<script setup lang="ts">
import {computed,nextTick,onMounted,onBeforeUnmount,ref,watch} from 'vue';
import {useQuery,useQueryClient} from '@tanstack/vue-query';
import {useRoute,useRouter} from 'vue-router';
import {CatalogIdSchema,SchedulePageResponseSchema,UpcomingMatchLinkSchema,UpcomingRostersResponseSchema,SCHEDULE_PAGE_LIMIT} from '@dota/contracts';
import {readCatalog,dateLabel,moscowDateLabel as moscow,CatalogRequestError} from '../catalog';
import {ownerAuth,accountAccess} from '../auth';
import {scheduleAutoAction,AUTO_SCHEDULE_CHECK_MS} from '../schedule-auto-refresh';
import UpcomingScenario from '../components/UpcomingScenario.vue';
import UpcomingTarget from '../components/UpcomingTarget.vue';
import {upcomingParticipants,upcomingParticipantKey,upcomingTeamLabel} from '../upcoming-participants';
const cache=useQueryClient(),selectedId=ref(''),busy=ref(false),error=ref('');
const route=useRoute(),router=useRouter();
const hasMatchLink=computed(()=>route.query.match!==undefined);
const linkedId=computed(()=>{const id=CatalogIdSchema.safeParse(route.query.match);return id.success?id.data:'';});
const linkedLookup=useQuery({
  queryKey:computed(()=>['upcoming-match',linkedId.value]),
  enabled:computed(()=>!!linkedId.value),
  queryFn:async({signal,queryKey})=>{
    const id=queryKey[1];
    const entry=await readCatalog('upcoming/matches/'+id,UpcomingMatchLinkSchema,signal);
    if(entry.match.providerMatchId!==id)throw Error('Получены сведения о другой встрече.');
    return entry;
  },
  retry:false,gcTime:0,refetchOnWindowFocus:false,refetchOnReconnect:false
});
const eventFilter=ref(''),page=ref(1),autoEnabled=ref(true);
const visible=ref(document.visibilityState==='visible'),online=ref(navigator.onLine);
const lastAttempts=new Map<number,number>(),lastReads=new Map<number,number>();
let autoTimer:ReturnType<typeof setInterval>|undefined,requestController:AbortController|undefined,disposed=false;
const pageKey=(number:number)=>number===1?['upcoming']:['upcoming',number];
const pagePath=(number:number,refresh=false)=>`upcoming${refresh?'/refresh':''}${number===1?'':`?page=${number}`}`;
const mutation=()=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:'{}'});
const selectedPanel=ref<HTMLElement|null>(null);
const setup=ref<InstanceType<typeof UpcomingScenario>|null>(null);
async function clearMatchLink(){
  if(!hasMatchLink.value)return;
  const query={...route.query};
  delete query.match;
  await router.replace({query});
}
async function closeMatch(){
  selectedId.value='';
  await clearMatchLink();
}
function focusPanel(){
  selectedPanel.value?.focus({preventScroll:true});
  selectedPanel.value?.scrollIntoView({block:'start',behavior:'instant'});
}
async function selectMatch(id:string){
  if(selected.value?.providerMatchId===id){focusPanel();return;}
  await clearMatchLink();
  selectedId.value=id;error.value='';await nextTick();focusPanel();
}
const schedule=useQuery({queryKey:computed(()=>pageKey(page.value)),
  queryFn:({signal,queryKey})=>readCatalog(pagePath(Number(queryKey[1]??1)),SchedulePageResponseSchema,signal),
  staleTime:60000,refetchOnWindowFocus:false,refetchOnReconnect:false});
async function changePage(number:number){
  if(busy.value||number<1||number>SCHEDULE_PAGE_LIMIT)return;
  busy.value=true;error.value='';
  try{
    const key=pageKey(number),saved=await cache.fetchQuery({queryKey:key,staleTime:60000,
      queryFn:({signal})=>readCatalog(pagePath(number),SchedulePageResponseSchema,signal)});
    if(saved.configured&&saved.reason==='not_loaded'){
      lastAttempts.set(number,Date.now());
      const loaded=await readCatalog(pagePath(number,true),SchedulePageResponseSchema,new AbortController().signal,mutation());
      if(loaded.status==='ready')lastAttempts.delete(number);
      cache.setQueryData(key,loaded);
    }
    await closeMatch();eventFilter.value='';page.value=number;
  }catch(e){error.value=e instanceof Error?e.message:'Не удалось загрузить страницу.';}finally{busy.value=false;}
}
const eventOptions=computed(()=>{
  const options=new Map<string,string>();
  for(const m of schedule.data.value?.snapshot?.data??[]){
    const id=m.tournament.providerTournamentId;
    if(!options.has(id))options.set(id,[m.league.name,m.eventSeries?.name,m.tournament.name].filter(Boolean).join(' · ')||'Турнир без названия');
  }
  return [...options].map(([id,label])=>({id,label}));
});
const upcoming=computed(()=>(schedule.data.value?.snapshot?.data??[]).filter(m=>m.status==='not_started'&&
  (m.scheduledAt===null||m.scheduledAt>schedule.data.value!.computedAt)));
const matches=computed(()=>upcoming.value.filter(m=>!eventFilter.value||m.tournament.providerTournamentId===eventFilter.value));
watch(eventFilter,()=>{void closeMatch();error.value='';},{flush:'sync'});
watch(linkedId,()=>{selectedId.value='';error.value='';},{flush:'sync'});
watch(matches,rows=>{if(selectedId.value&&!rows.some(m=>m.providerMatchId===selectedId.value)){selectedId.value='';error.value='';}},{flush:'sync'});
const linkedMatch=computed(()=>!linkedLookup.isError.value&&linkedLookup.data.value?.match.providerMatchId===linkedId.value
  ?linkedLookup.data.value:undefined);
watch(linkedMatch,entry=>{if(entry)page.value=entry.page;},{immediate:true});
const selected=computed(()=>hasMatchLink.value?linkedMatch.value?.match:matches.value.find(m=>m.providerMatchId===selectedId.value));
const tournament=computed(()=>selected.value?.tournament.providerTournamentId??'');
const rosters=useQuery({queryKey:computed(()=>['upcoming-rosters',tournament.value]),enabled:computed(()=>!!tournament.value),
  queryFn:({signal})=>readCatalog(`upcoming/tournaments/${tournament.value}`,UpcomingRostersResponseSchema,signal)});
const participants=computed(()=>selected.value?upcomingParticipants(selected.value):null);
watch(()=>linkedMatch.value?.match.providerMatchId,async id=>{
  if(!id)return;
  await nextTick();
  if(id!==linkedId.value)return;
  if(accountAccess.value?.canManageLineups&&participants.value?.complete&&setup.value)setup.value.focusRoles();
  else focusPanel();
},{flush:'post',immediate:true});
const expected=computed(()=>participants.value?.teams.map(t=>({...t,players:rosters.data.value?.snapshot?.data.find(r=>r.providerTeamId===t.providerTeamId)?.players??null}))??[]);
const linkError=computed(()=>{
  if(!hasMatchLink.value)return '';
  if(!linkedId.value)return 'Некорректный ID встречи в ссылке.';
  const failed=linkedLookup.error.value;
  return failed instanceof CatalogRequestError&&failed.status===404?'Встреча больше недоступна в предстоящем расписании.':failed?.message??'';
});
const message=(reason:string|null|undefined)=>({not_configured:'Источник расписания не настроен на сервере.',
  source_unavailable:'Не удалось обновить источник. Сохранённые данные показаны ниже.',refresh_in_progress:'Обновление уже выполняется. Перечитайте сохранённые данные через несколько секунд.',
  cooldown:'Повторное обновление пока недоступно.',invalid_cached_data:'Сохранённые данные требуют обновления.',not_loaded:'Данные ещё не загружены.'}[reason??'']??'');
async function refresh(kind:'schedule'|'rosters'){
  if(busy.value||disposed)return;
  busy.value=true;error.value='';const id=tournament.value;requestController=new AbortController();
  try{
    const init=mutation(),number=page.value;
    if(kind==='schedule'){
      lastAttempts.set(number,Date.now());lastReads.set(number,Date.now());
      await cache.cancelQueries({queryKey:pageKey(number),exact:true});
      const data=await readCatalog(pagePath(number,true),SchedulePageResponseSchema,requestController.signal,init);
      if(data.status==='ready')lastAttempts.delete(number);
      if(!disposed)cache.setQueryData(pageKey(number),data);
      if(linkedId.value&&!disposed)await linkedLookup.refetch();
      if(!disposed)await Promise.all([
        cache.invalidateQueries({queryKey:['series-forecast-readiness']}),
        cache.invalidateQueries({queryKey:['series-patch-practice']}),
      ]);
    }else{
      const data=await readCatalog(`upcoming/tournaments/${id}/refresh`,UpcomingRostersResponseSchema,requestController.signal,init);
      if(!disposed)cache.setQueryData(['upcoming-rosters',id],data);
    }
  }catch(e){error.value=e instanceof Error?e.message:'Не удалось обновить данные.';}finally{busy.value=false;}
}
// Decide once per stage on first open, never in the middle of editing on a later refetch.
const inspectedStages=new Set<string>();
watch(()=>[tournament.value,busy.value,rosters.isFetching.value,rosters.data.value] as const,([id,loading,fetching,data])=>{
  if(!id||loading||fetching||!data||inspectedStages.has(id))return;
  if(data.snapshot&&data.snapshot.source.endpoint!=='/tournaments/'+id+'/rosters')return;
  inspectedStages.add(id);
  if(!data.configured||data.refreshing||data.retryAt||!ownerAuth.value||accountAccess.value?.role!=='owner')return;
  if((!data.snapshot&&data.reason==='not_loaded')||
     (data.snapshot&&data.status==='stale'&&data.reason===null))void refresh('rosters');
});
// Check locally every 30s; only an expired/missing current page causes a bounded POST.
async function automaticTick(){
 if(disposed)return;
 const action=scheduleAutoAction({data:schedule.data.value,now:Date.now(),receivedAt:schedule.dataUpdatedAt.value||Date.now(),enabled:autoEnabled.value,
  allowed:!!ownerAuth.value&&accountAccess.value?.role==='owner',paused:!visible.value||!online.value||!!selected.value||
    (!!linkedId.value&&linkedLookup.isFetching.value)||busy.value||schedule.isFetching.value,
  lastAttemptAt:lastAttempts.get(page.value),lastReadAt:lastReads.get(page.value)});
 if(action==='refresh')await refresh('schedule');
 else if(action==='read'){lastReads.set(page.value,Date.now());await schedule.refetch();}
}
function wake(){visible.value=document.visibilityState==='visible';online.value=navigator.onLine;void automaticTick();}
watch([()=>schedule.data.value,schedule.isFetching,busy,page,selected,linkedLookup.isFetching,autoEnabled,accountAccess],()=>void automaticTick(),{flush:'post'});
onMounted(()=>{document.addEventListener('visibilitychange',wake);window.addEventListener('online',wake);window.addEventListener('offline',wake);autoTimer=setInterval(wake,AUTO_SCHEDULE_CHECK_MS);wake();});
onBeforeUnmount(()=>{disposed=true;requestController?.abort();if(autoTimer)clearInterval(autoTimer);document.removeEventListener('visibilitychange',wake);window.removeEventListener('online',wake);window.removeEventListener('offline',wake);});
</script>
<template>
  <section class="shell upcoming"><RouterLink to="/">← Личный кабинет</RouterLink>
    <p class="eyebrow">DOTA 2 · РАСПИСАНИЕ</p><h1>Предстоящие матчи</h1>
    <p v-if="accountAccess?.canManageLineups"><RouterLink to="/preparation">Подготовка команд · требуют внимания →</RouterLink></p>
    <RouterLink to="/tournament-rosters">Подготовить составы турнира</RouterLink>
    <p>Выберите встречу, сверьте ожидаемые составы и подготовьте свой сценарий одной карты.</p>
    <p>Уже начавшиеся встречи — в разделе <RouterLink to="/live">Live — матчи сейчас</RouterLink>.</p>
    <section class="panel" aria-label="Расписание встреч">
      <div class="account-row"><h2>Ближайшие встречи</h2>
        <button :disabled="busy||!schedule.data.value?.configured" @click="refresh('schedule')">{{busy?'Обновление…':'Обновить расписание'}}</button></div>
      <p class="hint">Источник: PandaScore · до 20 встреч на странице. Время — московское. Каждая страница обновляется не чаще раза в пять минут.</p>
      <label class="schedule-auto"><input v-model="autoEnabled" type="checkbox" :disabled="accountAccess?.role!=='owner'" /> Автообновление расписания раз в 5 минут</label>
      <p v-if="autoEnabled" class="hint" role="status">{{selected?'Автообновление на паузе, пока открыта встреча. Составы и роли сохраняются; расписание можно обновить вручную.':!online?'Нет соединения: автообновление на паузе.':'Автообновление работает для текущей страницы в активной вкладке. Кэш и паузы источника учитываются.'}}</p>
      <nav class="schedule-pages" aria-label="Страницы расписания">
        <button :disabled="busy||schedule.isFetching.value||page===1" @click="changePage(page-1)">Предыдущая страница</button>
        <span role="status">Страница {{page}}</span>
        <button :disabled="busy||schedule.isFetching.value||page===SCHEDULE_PAGE_LIMIT||schedule.data.value?.snapshot?.data.length!==20" @click="changePage(page+1)">Следующая страница</button>
      </nav>
      <p v-if="busy" role="status">Загрузка данных…</p>
      <p v-if="page===SCHEDULE_PAGE_LIMIT" class="hint">Достигнут предел просмотра — {{SCHEDULE_PAGE_LIMIT}} страниц. Полнота календаря не подтверждена.</p>
      <div class="event-filter"><label for="schedule-event-filter">Турнир в сохранённом расписании</label>
        <select id="schedule-event-filter" v-model="eventFilter" :disabled="!schedule.data.value?.snapshot" aria-describedby="event-filter-note">
          <option value="">Все турниры на этой странице</option>
          <option v-if="eventFilter&&!eventOptions.some(o=>o.id===eventFilter)" :value="eventFilter">PandaScore #{{eventFilter}} — отсутствует на странице</option>
          <option v-for="o in eventOptions" :key="o.id" :value="o.id">PandaScore #{{o.id}} · {{o.label}}</option>
        </select>
      </div>
      <p v-if="eventFilter" class="hint">Выбранный турнир: PandaScore #{{eventFilter}}.</p>
      <p id="event-filter-note" class="hint">Фильтр действует только на текущую страницу, а не на полный календарь. Он не подтверждает уровень Tier 1. При смене страницы или фильтра выбранная встреча и несохранённая форма сбрасываются. Состав страниц может меняться при обновлении источника.</p>
      <p v-if="schedule.isPending.value" role="status">Загрузка расписания…</p>
      <div v-else-if="schedule.error.value" role="alert"><p class="error">{{schedule.error.value.message}}</p><button @click="schedule.refetch()">Повторить чтение</button></div>
      <template v-if="schedule.data.value">
        <p v-if="schedule.data.value.reason" :class="schedule.data.value.reason==='source_unavailable'?'error':'hint'" role="status">{{message(schedule.data.value.reason)}}</p>
        <p v-if="schedule.data.value.snapshot" class="hint" role="status">Получено: {{dateLabel(schedule.data.value.snapshot.source.fetchedAt)}} · В ответе: {{schedule.data.value.snapshot.data.length}} · Предстоящих на странице: {{upcoming.length}} · Показано: {{matches.length}}</p>
        <p v-if="schedule.data.value.status==='stale'" class="warning">Сохранённое расписание устарело. Время и участники могли измениться.</p>
        <p v-if="schedule.data.value.retryAt" class="hint">Повторить после {{dateLabel(schedule.data.value.retryAt)}}</p>
        <p v-if="!matches.length&&eventFilter">На этой странице нет предстоящих встреч выбранного турнира. Это не означает, что их нет в полном расписании.</p>
        <p v-else-if="!matches.length">На этой странице предстоящих встреч нет. Вернитесь на предыдущую страницу или обновите расписание.</p>
        <div v-else class="table-scroll"><table><caption class="sr-only">Предстоящие встречи Dota 2</caption>
          <thead><tr><th scope="col">Начало</th><th scope="col">Встреча</th><th scope="col">Турнир</th><th scope="col">Формат</th></tr></thead>
          <tbody><tr v-for="m in matches" :key="m.providerMatchId" :class="{chosen:selected?.providerMatchId===m.providerMatchId}">
            <td>{{moscow(m.scheduledAt)}}</td><td><span class="match-name">{{upcomingParticipants(m).label}}</span>
              <span v-if="!upcomingParticipants(m).complete&&m.name" class="hint source-name">Запись источника: {{m.name}}</span>
              <button :disabled="busy||schedule.isFetching.value" :aria-pressed="selected?.providerMatchId===m.providerMatchId" @click="selectMatch(m.providerMatchId)">Выбрать</button></td>
            <td>{{m.league.name??'Турнир не назван'}} · {{m.eventSeries?.name}} · {{m.tournament.name??'Стадия не указана'}}</td>
            <td>{{m.seriesBestOf?'BO'+m.seriesBestOf:'Не объявлен'}}</td>
          </tr></tbody>
        </table></div>
      </template>
    </section>
    <p v-if="error" class="error" role="alert">{{error}}</p>
    <p v-if="linkedId&&linkedLookup.isPending.value" role="status">Открываем встречу…</p>
    <div v-if="linkError" role="alert">
      <p>{{linkError}}</p>
      <button type="button" @click="closeMatch">Закрыть ссылку</button>
    </div>
    <section v-if="selected" ref="selectedPanel" class="panel" tabindex="-1" aria-label="Ожидаемые составы">
      <RouterLink :to="`/tournament-rosters/${selected.tournament.providerTournamentId}`">Составы всех участников этого турнира →</RouterLink>
      <button type="button" :disabled="busy" @click="closeMatch">Закрыть встречу</button>
      <div class="account-row"><h2>{{participants?.complete?(selected.name??participants.label):participants?.label}}</h2><button :disabled="busy||!rosters.data.value?.configured" @click="refresh('rosters')">Обновить составы</button></div>
      <p>{{moscow(selected.scheduledAt)}} · {{selected.league.name}} · {{selected.tournament.name}}</p>
      <p v-if="!participants?.complete&&selected.name" class="hint">Запись источника: {{selected.name}}</p>
      <p v-if="participants?.message" class="warning" role="status">{{participants.message}}</p>
      <p v-if="!participants?.complete" class="hint">Для привязки прогноза к этой встрече нужны два разных участника источника. Команда из другой заявки турнира не подставляется вместо соперника.</p>
      <p v-if="rosters.isPending.value" role="status">Загрузка составов…</p><p v-if="rosters.error.value" class="error" role="alert">{{rosters.error.value.message}}</p>
      <template v-if="rosters.data.value">
        <p v-if="rosters.data.value.reason" class="hint" role="status">{{message(rosters.data.value.reason)}}</p>
        <p v-if="rosters.data.value.snapshot" class="hint">Источник: PandaScore · Получено: {{dateLabel(rosters.data.value.snapshot.source.fetchedAt)}}</p>
        <p v-if="rosters.data.value.status==='stale'" class="warning">Заявки устарели. Проверьте актуальный состав.</p>
        <p v-if="rosters.data.value.retryAt" class="hint">Повторить после {{dateLabel(rosters.data.value.retryAt)}}</p>
      </template>
      <UpcomingScenario ref="setup" :key="upcomingParticipantKey(selected)" :match="selected" :roster-version="rosters.data.value?.snapshot?.source.payloadSha256" />
      <details :open="!participants?.complete"><summary>Заявка турнира и участники источника</summary>
      <p>Здесь ожидаемые заявки на турнир. Поздние замены могут ещё не попасть в источник. Порядок списка не определяет роли.</p>
      <div class="expected-columns"><article v-for="(t,i) in expected" :key="t.providerTeamId">
        <h3>{{participants?.complete?`Команда ${i===0?'A':'B'}`:'Известный участник'}} · {{upcomingTeamLabel(t)}}</h3>
        <p class="hint">ID PandaScore: {{t.providerTeamId}}</p>
        <p v-if="t.players===null">Заявка ещё не загружена или отсутствует у источника.</p>
        <template v-else><p class="hint">В заявке: {{t.players.length}} игроков</p>
          <p v-if="t.players.length!==5" class="warning">Нужно вручную уточнить пятёрку.</p>
          <ul><li v-for="p in t.players" :key="p.providerPlayerId">{{p.name??'Имя не указано'}}</li></ul>
        </template>
      </article><article v-if="!participants?.complete" aria-label="Отсутствующий участник">
        <h3>{{expected.length===1?'Соперник не указан':'Участники не указаны'}}</h3><p>Уточните участников в источнике после обновления расписания.</p>
      </article></div>
      </details>
      <UpcomingTarget :key="'target:'+upcomingParticipantKey(selected)" :match="selected" :page="page" />
    </section>
  </section>
</template>
<style scoped>
.schedule-auto{display:flex;align-items:center;gap:8px;margin-block:12px}.schedule-auto input{width:auto;flex:none}
.event-filter{display:grid;gap:var(--space-2);margin-block:var(--space-4);min-width:0}.event-filter select{width:100%;max-width:100%;min-width:0}
.expected-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-6)}article{min-width:0}article li{padding-block:4px;overflow-wrap:anywhere}
.upcoming td{vertical-align:top;min-width:130px}.chosen{background:var(--color-elevated)}.upcoming h2{overflow-wrap:anywhere}
.match-name{display:block;margin-bottom:8px}
.source-name{display:block;margin-bottom:8px}
.schedule-pages{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-block:16px}.schedule-pages button{white-space:normal}
summary{cursor:pointer;min-height:44px;padding-block:12px}
@media(max-width:680px){.expected-columns{grid-template-columns:1fr}.upcoming{padding-inline:14px}.panel{padding:16px}}
</style>
