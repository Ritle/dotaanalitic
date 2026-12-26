<script setup lang="ts">
import AccountFiveReadiness from '../components/AccountFiveReadiness.vue';
import {computed,onBeforeUnmount,onMounted,ref} from 'vue';
import {useQueryClient} from '@tanstack/vue-query';
import type {RosterCatalogueBinding} from '@dota/contracts';
import {InboxSchema,InboxEditorSchema} from '../../../api/src/modules/upcoming/inbox-contract';
import {accountAccess,ownerAuth} from '../auth';
import {readCatalog,dateLabel} from '../catalog';
import TournamentTeamReview from '../components/TournamentTeamReview.vue';
import LineupSyncStatus from '../components/LineupSyncStatus.vue';

type Inbox=ReturnType<typeof InboxSchema.parse>;
type Issue=Inbox['issues'][number];
const owner=computed(()=>accountAccess.value?.canManageLineups===true);
const query=useQueryClient();
const inbox=ref<Inbox>(),active=ref<Issue>(),editor=ref<ReturnType<typeof InboxEditorSchema.parse>>();
const loading=ref(false),opening=ref(false),saving=ref(false),error=ref(''),notice=ref(''),editError=ref('');
const search=ref(''),reason=ref('');
type Delivery={key:string;name:string;label:string;teamId:string;providerTeamId:string;tournamentId:string;
 bindingRevision:number;roleRevision?:number;stageCheck?:string;delivered:boolean};
const deliveries=ref<Delivery[]>([]);
function dismiss(key:string){deliveries.value=deliveries.value.filter(row=>row.key!==key);}
const filters=computed(()=>{
 const counts=new Map<string,number>();
 for(const issue of inbox.value?.issues??[])for(const label of new Set(issue.reasons.map(reasonLabel)))
   counts.set(label,(counts.get(label)??0)+1);
 return Array.from(counts);
});
const teams=computed(()=>{
 const grouped=new Map<string,Issue[]>();
 for(const issue of inbox.value?.issues??[]){
  const issues=grouped.get(issue.providerTeamId)??[];
  issues.push(issue);grouped.set(issue.providerTeamId,issues);
 }
 return Array.from(grouped,([id,issues])=>({id,issues,name:issues.find(i=>i.name)?.name??'Команда '+id}))
   .sort((a,b)=>a.name.localeCompare(b.name,'ru'));
});
const visible=computed(()=>{
 const text=search.value.trim().toLowerCase();
 return teams.value.map(group=>({...group,issues:group.issues.filter(row=>
  (!reason.value||row.reasons.map(reasonLabel).includes(reason.value))&&
  [group.name,group.id,row.label,row.tournamentId].some(term=>term.toLowerCase().includes(text))
 )})).filter(group=>group.issues.length);
});
const reasons:Record<string,string>={
 roles_missing:'Нужны роли игроков',saved_roles_changed:'Проверьте роли новой пятёрки',
 five_requires_selection:'Выберите пять игроков',account_link_missing:'Нужно связать игроков с аккаунтами',
 account_link_conflict:'Есть несколько привязок аккаунта',saved_account_changed:'Изменился аккаунт игрока',
 shared_accounts_changed:'Пятёрка отличается от общей',organization_unresolved:'Уточните организацию',
 saved_five_changed:'Изменилась заявка',entrant_overlap:'Игрок указан у нескольких участников',
 manual_protected:'Есть отдельное решение владельца',source_stale:'Заявка устарела',
 identity_unverified:'Не подтверждена принадлежность аккаунта игроку',identity_conflict:'Данные аккаунта противоречат друг другу',
 source_older_than_decision:'Заявка получена раньше последнего подтверждения',source_receipt_missing:'Нет свежей заявки турнира'
 ,account_five_changed:'Состав изменился — обновите список',account_five_invalid:'Проверьте сохранённую пятёрку',source_receipt_mismatch:'Не удалось проверить источник заявки',
 team_not_in_roster:'Команды нет в текущей заявке',source_duplicate_team:'Команда повторяется в заявке',source_duplicate_player:'Игрок повторяется в заявке'
};
function reasonLabel(key:string){return reasons[key]??'Проверьте данные заявки';}
function preparationResult(row:Delivery){
 if(!row.stageCheck)return 'Нет данных для сверки с проверкой на VPS.';
 if(error.value)return 'Результат проверки на VPS сейчас недоступен.';
 const matches=inbox.value?.checks?.filter(check=>check.stageCheck===row.stageCheck&&
  check.tournamentId===row.tournamentId&&check.providerTeamId===row.providerTeamId);
 if(matches?.length!==1)return 'Ожидаем проверки этой версии заявки на VPS.';
 const result=matches[0]!;
 const time=' · '+dateLabel(result.checkedAt);
 if(result.status==='ready'&&!result.reasons.length)return 'Заявка проверена. Состав и роли готовы'+time;
 const reasons=[...new Set(result.reasons.map(reasonLabel))].join(' · ');
 const state=result.status==='review'?'Требуется проверка владельца':'Проверка не завершена';
 return [state,reasons].filter(Boolean).join(' · ')+time;
}
function explain(issue:Issue){return issue.reasons.map(reasonLabel).join(' · ')||'Проверьте заявку';}
function path(issue:Issue){return 'upcoming/tournaments/'+issue.tournamentId+'/teams/'+issue.providerTeamId+'/catalogue';}
const lifetime=new AbortController();
let pending=new AbortController();
function close(){
 pending.abort();active.value=undefined;editor.value=undefined;editError.value='';opening.value=false;
}
let timer:ReturnType<typeof setInterval>|undefined;
onBeforeUnmount(()=>{clearInterval(timer);lifetime.abort();pending.abort();});
async function load(){
 if(!owner.value||loading.value)return;
 loading.value=true;error.value='';
 try{
  const checks=deliveries.value.some(row=>row.stageCheck);
  inbox.value=await readCatalog('upcoming/preparation-inbox'+(checks?'?checks=1':''),InboxSchema,lifetime.signal);
  if(!filters.value.some(([key])=>key===reason.value))reason.value='';
 }
 catch{error.value='Список проверок на VPS недоступен. Проверьте подключение или откройте составы турниров.';}
 finally{loading.value=false;}
}
onMounted(()=>{
 void load();
 timer=setInterval(()=>{
  if(document.visibilityState==='visible'&&!active.value&&(deliveries.value.some(row=>row.delivered&&row.stageCheck)||inbox.value?.automaticReady?.length))void load();
 },60000);
});
async function open(issue:Issue){
 if(saving.value||loading.value)return;
 close();notice.value='';pending=new AbortController();const {signal}=pending;
 active.value=issue;opening.value=true;
 try{
  const result=await readCatalog(path(issue)+'/review-five',InboxEditorSchema,signal,{method:'POST',
    headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:'{}'});
  if(result.team.providerTeamId!==issue.providerTeamId)throw Error('Заявка изменилась. Перечитайте список.');
  if(!signal.aborted)editor.value=result;
 }catch(e){if(!signal.aborted)editError.value=e instanceof Error?e.message:'Не удалось получить заявку.';}
 finally{if(!signal.aborted)opening.value=false;}
}
async function saved(scope:'stage'|'general'|'accounts',binding:RosterCatalogueBinding,roleRevision?:number,stageCheck?:string){
 const issue=active.value;
 if(scope==='stage'&&issue){
  const {providerTeamId,tournamentId,label}=issue;
  const key=tournamentId+':'+providerTeamId;
  dismiss(key);
  deliveries.value.unshift({key,label,stageCheck,delivered:false,name:editor.value?.name??issue.name??binding.teamName,
   teamId:binding.teamId,providerTeamId,tournamentId,bindingRevision:binding.revision,
   roleRevision:binding.source.tournamentId===tournamentId&&binding.providerTeamId===providerTeamId?roleRevision:undefined});
 }
 notice.value=scope==='stage'?'Пятёрка и роли сохранены только для этого этапа. Общий состав не изменён.'
  :scope==='accounts'?'Аккаунты пятёрки подтверждены. Роли проверит сервер при обновлении заявки.'
  :'Пятёрка и роли сохранены. Сервер повторно проверит заявки в следующем цикле.';
 close();
 await Promise.all([load(),...['roster-catalogue','roster-prepared','owner-lineup-template','compare'].map(key=>
   query.invalidateQueries({queryKey:[key]}))]);
}
</script>

<template>
 <main class="shell">
  <nav><RouterLink to="/">← Личный кабинет</RouterLink><RouterLink to="/tournament-rosters">Все составы турниров →</RouterLink></nav>
  <h1>Подготовка команд</h1>
  <p v-if="!owner">Исправлять составы и роли может только владелец.</p>
  <section v-else class="panel">
   <div class="summary">
    <h2>Требуют внимания<span v-if="inbox"> · {{teams.length}}</span></h2>
    <button :disabled="loading||!!active" @click="load">Обновить список</button>
   </div>
   <p v-if="notice" role="status" class="success">{{notice}}</p>
   <section v-if="deliveries.length" class="deliveries" aria-label="Передача составов на VPS">
    <h3>Передача составов на VPS</h3>
    <p class="hint">После передачи в реестр сервер отдельно проверяет готовность заявки.</p>
    <div v-for="row in deliveries" :key="row.key" class="summary">
     <div>
      <strong>{{row.name}} · {{row.label}}</strong>
      <span class="hint"> · Этап {{row.tournamentId}} · Состав №{{row.bindingRevision}}<template v-if="row.roleRevision"> · Роли №{{row.roleRevision}}</template></span>
      <LineupSyncStatus v-if="row.roleRevision" :key="row.bindingRevision" @delivered="row.delivered=$event"
       :team-id="row.teamId" :provider-team-id="row.providerTeamId"
       :tournament-id="row.tournamentId" :binding-revision="row.bindingRevision" :role-revision="row.roleRevision"/>
      <p v-else class="warning" role="status">Не удалось сверить версию ролей. Проверьте передачу на странице турнира.</p>
      <p v-if="row.delivered" role="status">{{preparationResult(row)}}</p>
     </div>
     <div class="summary">
      <RouterLink :to="'/tournament-rosters/'+row.tournamentId">Открыть турнир</RouterLink>
      <button type="button" :aria-label="'Скрыть статус передачи '+row.name+' · '+row.label" @click="dismiss(row.key)">Скрыть</button>
     </div>
    </div>
   </section>
   <p v-if="loading" role="status">Получаем проверки с VPS…</p>
   <p v-if="error" role="alert">{{error}}</p>
   <template v-if="inbox">
    <p class="hint">Этапов в работе {{inbox.activeStages}} · Список получен {{dateLabel(inbox.checkedAt)}}</p>
    <p v-if="inbox.waitingStages" class="warning">Этапов без свежей проверки {{inbox.waitingStages}}. Сервер ждёт заявки или повторяет загрузку.</p>
    <p v-if="inbox.pendingChecks" class="hint">После изменения общей пятёрки ожидают проверки {{inbox.pendingChecks}} заявок.</p>
    <p v-if="!teams.length&&!error&&!loading">{{inbox.activeStages?'Нет открытых вопросов по проверенным заявкам.':'Пока нет активных этапов.'}}</p>
    <details v-if="inbox.automaticReady?.length" class="automatic-ready">
     <summary>Готовы автоматически · {{inbox.automaticReady.length}}</summary>
     <p class="hint">Эти пятёрки можно использовать для сравнения. Подтверждение владельцем не подменяется автоматической оценкой.</p>
     <article v-for="row in inbox.automaticReady" :key="row.tournamentId+':'+row.providerTeamId">
      <h3>{{row.name??'Команда '+row.providerTeamId}} · {{row.label}}</h3>
      <AccountFiveReadiness :preparation="row.preparation"/>
      <RouterLink :to="'/tournament-rosters/'+row.tournamentId">Открыть турнир и матчи →</RouterLink>
     </article>
    </details>
    <div v-if="teams.length" class="filters">
     <label>Команда или турнир<input v-model="search" type="search" placeholder="Название или ID" :disabled="!!active"></label>
     <label>Причина<select v-model="reason" :disabled="!!active">
      <option value="">Все заявки · {{inbox.issues.length}}</option>
      <option v-for="[key,count] in filters" :key="key" :value="key">{{key}} · {{count}}</option>
     </select></label>
     <button v-if="search||reason" :disabled="!!active" @click="search='';reason=''">Сбросить</button>
    </div>
    <p v-if="teams.length&&!visible.length">По этим условиям заявок нет.</p>
    <article v-for="group in visible" :key="group.id">
     <h3>{{group.name}}</h3>
     <div v-for="issue in group.issues" :key="issue.tournamentId" class="issue">
      <div><strong>{{explain(issue)}}</strong><div class="hint">{{issue.label}} · {{dateLabel(issue.checkedAt)}}</div></div>
      <button v-if="active!==issue" :disabled="!!active||loading" @click="open(issue)">Проверить</button>
      <button v-else :disabled="saving" @click="close">Закрыть</button>
      <div v-if="active===issue" class="editor">
       <p v-if="opening" role="status">Сверяем актуальную заявку…</p>
       <p v-if="editError" role="alert">{{editError}} <button @click="open(issue)">Повторить</button></p>
       <template v-if="editor">
        <p>{{editor.name??group.name}} · Заявка PandaScore от {{dateLabel(editor.fetchedAt)}}</p>
        <p v-if="editor.team.status==='incomplete'" class="warning">В заявке меньше пяти игроков. Дождитесь публикации полного состава.</p>
         <TournamentTeamReview v-else combined :team="editor.team" :path="path(issue)" :name="editor.name"
          @saving="saving=$event" @reload="open(issue)" @saved="saved" @accounts-saved="saved('accounts',$event)"/>
       </template>
       <RouterLink :to="'/tournament-rosters/'+issue.tournamentId">Открыть турнир и проверить организацию →</RouterLink>
      </div>
     </div>
    </article>
   </template>
  </section>
 </main>
</template>

<style scoped>
.filters{display:flex;align-items:end;gap:var(--space-3);margin-block:var(--space-4);flex-wrap:wrap}
.filters label{flex:1;display:grid;gap:var(--space-2)}
nav,.summary,.issue{display:flex;align-items:center;justify-content:space-between;gap:var(--space-3);flex-wrap:wrap}
article{border-top:1px solid var(--color-border);padding-block:var(--space-4)}
h2,h3{margin:0}
.issue{padding-block:var(--space-2)}
.issue strong{color:var(--color-warning)}
.editor{width:100%;min-width:0}
.deliveries{background:var(--color-elevated);border:1px solid var(--color-border);border-radius:var(--radius-md);padding:var(--space-4);margin-block:var(--space-3)}
.deliveries>.summary{border-top:1px solid var(--color-border);padding-top:var(--space-3);overflow-wrap:anywhere}
.editor>a{display:inline-block;margin-top:var(--space-3)}
.success{color:var(--color-success)}
</style>
