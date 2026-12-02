<script setup lang="ts">
import {ref,onBeforeUnmount,watch} from 'vue';
import {BracketCheckSchema,QualifierStageStatusSchema,QualifierSuggestionSchema,type QualifierBindingSchema} from '../../../api/src/modules/upcoming/qualifier-contract';
import {ownerAuth} from '../auth';
import {readCatalog,dateLabel} from '../catalog';
const props=defineProps<{tournamentId:string;label:string;organizationEditors:ReadonlySet<string>;organizationRevision:number;initialOpen?:boolean}>();
const emit=defineEmits<{editOrganization:[pandaTeamId:string]}>();
const stage=ref<ReturnType<typeof QualifierStageStatusSchema.parse>['stage']>(null);
const selection=ref<ReturnType<typeof QualifierStageStatusSchema.parse>['selection']>(null);
const league=ref(''),label=ref(props.label),url=ref(''),from=ref(''),until=ref(''),exclusive=ref(false);
const busy=ref(false),loaded=ref(false),error=ref('');
const lifetime=new AbortController();
onBeforeUnmount(()=>lifetime.abort());
const path='upcoming/tournaments/'+props.tournamentId+'/closed-qualifier';
const suggestion=ref<ReturnType<typeof QualifierSuggestionSchema.parse>|null>(null);
const suggesting=ref(false),suggestionFailed=ref(false);
const comparison=ref<ReturnType<typeof BracketCheckSchema.parse>|null>(null);
const comparing=ref(false),comparisonError=ref('');
const refreshedAfterEdit=ref(false);
let checkVersion=0;
const bracketIssueLabels:Record<NonNullable<typeof comparison.value>['candidates'][number]['issues'][number]['reason'],string>={
  missing_team:'Сетка не позволяет определить обе команды',
  shared_organization_id:'Один игровой ID привязан к нескольким организациям PandaScore',
  duplicate_name:'У разных команд совпадает название',
  revoked_link:'Связь организации отозвана',
  different_confirmed_id:'Подтверждённый ID организации отличается от игровой сетки',
  multiple_meetings:'В PandaScore есть несколько подходящих встреч',
  no_meeting:'Подходящая встреча в PandaScore не найдена',
  missing_meeting_result:'У встречи PandaScore пока нет подтверждённого времени или результата',
  different_teams:'В записях одной встречи разные игровые команды',
  map_count:'Число сыгранных карт расходится',
  map_details:'Данные о картах неполные или противоречивые',
};
async function checkBrackets(afterEdit=false){
  if(comparing.value&&!afterEdit)return;
  const version=++checkVersion;
  comparing.value=true;comparisonError.value='';refreshedAfterEdit.value=false;
  try{
    const report=await readCatalog(path+'/check-brackets',BracketCheckSchema,lifetime.signal,{method:'POST',
      headers:{'Content-Type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:'{}'});
    if(version!==checkVersion||lifetime.signal.aborted)return;
    if(report.finished===null&&comparison.value?.finished!=null)throw new Error('Qualifier report unavailable');
    comparison.value=report;
    refreshedAfterEdit.value=afterEdit&&report.finished!==null;
  }catch{
    if(version===checkVersion&&!lifetime.signal.aborted){
      comparisonError.value=comparison.value
        ?'Не удалось обновить сверку. Показан предыдущий отчёт. Повторите запрос.'
        :'Не удалось сверить сетки. Можно повторить запрос.';
    }
  }finally{if(version===checkVersion)comparing.value=false;}
}
watch(()=>props.organizationRevision,()=>{
  if(!stage.value&&(comparison.value||comparing.value))void checkBrackets(true);
});
async function suggest(){
  suggesting.value=true;
  try{
    const data=await readCatalog(path+'/suggest',QualifierSuggestionSchema,lifetime.signal,{method:'POST',
      headers:{'Content-Type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:'{}'});
    suggestion.value=data;
    if(!exclusive.value){
      if(!league.value&&data.candidates.length===1)league.value=data.candidates[0]!.id;
      if(data.period&&!from.value&&!until.value){
        from.value=data.period.fromAt.slice(0,-1);
        until.value=data.period.untilAt.slice(0,-1);
      }
    }
  }catch{if(!lifetime.signal.aborted)suggestionFailed.value=true;}
  finally{suggesting.value=false;}
}
async function request(action='',body?:object){
  if(busy.value)return;
  busy.value=true;error.value='';
  try{
    const init=body?{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)}:undefined;
    const status=await readCatalog(path+action,QualifierStageStatusSchema,lifetime.signal,init);
    stage.value=status.stage;selection.value=status.selection;
    if(action==='/disable')exclusive.value=false;
    loaded.value=true;
    if(!stage.value&&!selection.value&&!suggestion.value&&!suggesting.value&&!suggestionFailed.value)void suggest();
  }catch(e){if(!lifetime.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось получить настройку.';}
  finally{busy.value=false;}
}
function confirm(){
  const data:ReturnType<typeof QualifierBindingSchema.parse>={leagueId:league.value.trim(),label:label.value.trim(),bracketUrl:url.value.trim(),
    fromAt:new Date(from.value+'Z').toISOString(),untilAt:new Date(until.value+'Z').toISOString(),exclusiveWindow:true};
  if(exclusive.value)void request('',data);
}
const reasons:Record<string,string>={pending:'Ожидает фоновой проверки',scanned:'Сетка проверена',reviewed_list:'Сбор по проверенным ID карт',empty:'В сетке пока нет карт периода',
  source_conflict:'Есть расхождение источников',league_conflict:'ID лиги расходится',source_error:'Источник временно недоступен',
  missing_source:'Ожидаем полные сведения карты',token_missing:'Для сверки нужен токен STRATZ у worker',
  rate_limited:'Ожидаем восстановления квоты',not_completed:'Ожидаем завершения карты',dismissed:'Исключено владельцем'};
</script>
<template>
 <details :open="initialOpen" @toggle="!loaded && ($event.target as HTMLDetailsElement).open && request()">
  <summary>Автосбор закрытой квалификации</summary>
  <p v-if="busy" role="status">Загружаем…</p>
  <p v-if="error" role="alert">{{error}} <button type="button" :disabled="busy" @click="request()">Перечитать</button></p>
  <template v-if="stage">
   <p><a :href="stage.bracketUrl">{{stage.label}}</a> · лига {{stage.leagueId}} · {{dateLabel(stage.fromAt)}} — {{dateLabel(stage.untilAt)}}</p>
   <p role="status">{{reasons[stage.status]??stage.status}} · проверено карт {{stage.verified}} · в очереди {{stage.pending}} · требуют проверки {{stage.issues.filter(i=>i.reason!=='dismissed').length}}</p>
   <p v-if="stage.lastScan">Сетка получена {{dateLabel(stage.lastScan)}}</p>
   <ul v-if="stage.issues.length"><li v-for="issue in stage.issues" :key="issue.matchId">
    <a :href="`https://www.opendota.com/matches/${issue.matchId}`">Карта {{issue.matchId}}</a> ·
    <a :href="`https://stratz.com/matches/${issue.matchId}`">STRATZ</a> · {{reasons[issue.reason]??issue.reason}}
    <template v-if="['source_conflict','missing_source','dismissed'].includes(issue.reason)">
     <button type="button" :disabled="busy" @click="request('/review',{stageId:stage.id,matchId:issue.matchId,action:'retry'})">Проверить снова</button>
     <button v-if="issue.reason!=='dismissed'" type="button" :disabled="busy" @click="request('/review',{stageId:stage.id,matchId:issue.matchId,action:'dismiss'})">Исключить из этапа</button>
    </template>
   </li></ul>
   <button type="button" :disabled="busy" @click="request()">Обновить статус</button>
   <button type="button" :disabled="busy" @click="request('/disable',{stageId:stage.id})">Отключить этап</button>
  </template>
  <template v-else-if="loaded && selection">
   <p>{{selection.label}} · карт в проверенном списке: {{selection.mapCount}}</p>
   <p>После сверки результата и команд карты появятся в сравнении.</p>
   <button type="button" :disabled="busy" @click="request('/reviewed',{revision:selection.revision})">Подключить проверенные карты</button>
  </template>
  <form v-else-if="loaded" @submit.prevent="confirm">
   <p v-if="suggesting" role="status">Ищем даты этапа и игровую лигу…</p>
   <p v-else-if="suggestionFailed||suggestion?.status==='unavailable'">Сведения об этапе недоступны. Можно заполнить форму вручную.</p>
   <p v-else-if="suggestion?.status==='not_closed'">В PandaScore у выбранного этапа нет обозначения закрытого отбора. Сверьте этап по сетке.</p>
   <template v-else-if="suggestion?.status==='closed'">
    <p>PandaScore · {{dateLabel(suggestion.stageFetchedAt)}} · {{suggestion.period?'Границы этапа доступны для сверки.':'Полные даты этапа отсутствуют.'}}</p>
    <p v-if="suggestion.catalogueFetchedAt">Каталог OpenDota · {{dateLabel(suggestion.catalogueFetchedAt)}}</p>
    <p v-if="!suggestion.candidates.length">Игровая лига не найдена в локальном каталоге. Введите ID по сетке.</p>
    <p v-else-if="suggestion.candidates.length===1">В каталоге найдена лига <a :href="'https://www.opendota.com/leagues/'+suggestion.candidates[0]!.id">{{suggestion.candidates[0]!.name}}</a>. Сверьте регион и период с сеткой.</p>
    <fieldset v-else><legend>Подходят несколько игровых лиг. Сверьте ID по сетке.</legend>
     <div v-for="candidate in suggestion.candidates" :key="candidate.id">
      <label><input v-model="league" type="radio" name="qualifier-league" :value="candidate.id" /> {{candidate.name}} · {{candidate.id}}</label>
      <a :href="'https://www.opendota.com/leagues/'+candidate.id" :aria-label="'Посмотреть лигу '+candidate.id+' в OpenDota'">OpenDota</a>
     </div>
    </fieldset>
    <template v-if="suggestion.candidates.length && suggestion.period">
     <button type="button" :disabled="comparing" @click="checkBrackets()">Сверить по сыгранным встречам</button>
     <p v-if="comparing" role="status">{{comparison?'Обновляем отчёт сверки…':'Сверяем встречи PandaScore с игровыми сетками Valve…'}}</p>
     <p v-if="comparisonError" role="alert">{{comparisonError}}</p>
     <section v-if="comparison" aria-label="Сверка игровых лиг" aria-live="polite" :aria-busy="comparing">
      <p v-if="refreshedAfterEdit" role="status">Сверка обновлена после изменения привязки.</p>
      <p v-if="comparison.period">Период PandaScore · {{dateLabel(comparison.period.fromAt)}} — {{dateLabel(comparison.period.untilAt)}} · источники запрошены {{dateLabel(comparison.checkedAt)}}</p>
      <p v-if="comparison.finished===null">Полный список встреч для сверки недоступен.</p>
      <p v-else-if="!comparison.finished">В PandaScore пока нет сыгранных встреч для сверки.</p>
      <ul v-else><li v-for="row in comparison.candidates" :key="row.id">
       <strong>Лига {{row.id}}</strong> ·
       <span v-if="row.status==='empty'">сетка Valve пуста</span>
       <span v-else-if="row.status==='outside'">в сетке нет серий за этот период</span>
       <span v-else-if="row.status==='unavailable'">данные сетки недоступны для сверки</span>
       <span v-else>Совпали {{row.matched}} из {{comparison.finished}} встреч · карт {{row.maps}}<template v-if="row.unresolved"> · записи Valve без однозначного соответствия: {{row.unresolved}}</template></span>
       <span v-if="row.unidentified"> · не удалось определить пару команд в {{row.unidentified}} записях</span>
       <span v-if="row.bothConfirmed"> · по подтверждённым ID обеих команд — {{row.bothConfirmed}}</span>
       <span v-if="row.oneConfirmed"> · по ID одной команды и названию другой — {{row.oneConfirmed}}</span>
       <details v-if="row.issues.length">
        <summary>Причины расхождений</summary>
        <ul><li v-for="issue in row.issues" :key="issue.seriesIds.join(',')">
         {{bracketIssueLabels[issue.reason]}} · серии Valve {{issue.seriesIds.join(', ')}}
         <template v-if="issue.meetingIds.length"> · встречи PandaScore {{issue.meetingIds.join(', ')}}</template>
         <template v-if="issue.mapCounts"> · карт Valve {{issue.mapCounts.valve}}, PandaScore {{issue.mapCounts.pandaScore}}</template>
         <ul><li v-for="team in issue.nativeTeams" :key="team.id??'missing'">
          {{team.name||'Команда без названия'}}<template v-if="team.id"> · игровой ID {{team.id}}</template>
          <strong v-if="team.affected"> · требуется уточнение</strong>
          <button v-if="team.pandaTeamId&&organizationEditors.has(team.pandaTeamId)" type="button"
           :aria-label="'Редактировать организацию'+(team.name?' — '+team.name:' PandaScore '+team.pandaTeamId)"
           @click="emit('editOrganization',team.pandaTeamId)">Редактировать организацию</button>
         </li></ul>
        </li></ul>
       </details>
       <ul v-else-if="row.ambiguous.length"><li v-for="m in row.ambiguous" :key="m.id">{{m.teams}} · встреча {{m.id}} · требуется уточнение</li></ul>
      </li></ul>
     </section>
    </template>
   </template>
   <label>Название этапа и регион <input v-model="label" required maxlength="160" /></label>
   <label>Игровой ID лиги Dota <input v-model="league" required pattern="[1-9][0-9]*" inputmode="numeric" /></label>
   <label>Ссылка на сетку <input v-model="url" required type="url" placeholder="https://" /></label>
   <label>Начало этапа UTC <input v-model="from" required type="datetime-local" step="0.001" /></label>
   <label>Конец периода UTC, исключительно <input v-model="until" required type="datetime-local" step="0.001" /></label>
   <label><input v-model="exclusive" type="checkbox" required /> По сетке в этой игровой лиге в указанный период проходят только матчи выбранной закрытой квалификации.</label>
   <button type="submit" :disabled="busy||!exclusive">Подтвердить этап и включить автосбор</button>
  </form>
 </details>
</template>
