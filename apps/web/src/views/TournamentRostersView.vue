<script setup lang="ts">
import AccountFiveReadiness from '../components/AccountFiveReadiness.vue';
import LineupSyncStatus from '../components/LineupSyncStatus.vue';
import {computed,ref,watch,onMounted,onBeforeUnmount} from 'vue';
import {useRoute,useRouter} from 'vue-router';
import {useQueryClient} from '@tanstack/vue-query';
import {rosterOverlaps,TournamentRosterOptionsSchema,UpcomingRostersResponseSchema,SchedulePageResponseSchema,type ExpectedTeam,type HistoryRefreshResponse,type UpcomingMatch,type StageHistoryOrganization} from '@dota/contracts';
import {TournamentTeamRolesPreparationSchema,type TournamentTeamRolesPreparation} from '../../../api/src/modules/catalog/lineup-templates-contract';
import {ownerAuth,accountAccess} from '../auth';
import {readCatalog,dateLabel,moscowDateLabel} from '../catalog';
import {upcomingParticipants,upcomingTeamLabel} from '../upcoming-participants';
import {roleName} from '../role-suggestions';
import {roleSortedRows} from '../role-display';
import TournamentTeamReview from '../components/TournamentTeamReview.vue';
import QualifierCollection from '../components/QualifierCollection.vue';
import {ReviewedQualifierOptionsSchema} from '../../../api/src/modules/upcoming/qualifier-contract';
import TournamentTeamRoles from '../components/TournamentTeamRoles.vue';
import TournamentHistoryOrganization from '../components/TournamentHistoryOrganization.vue';
import TournamentStageOrganization from '../components/TournamentStageOrganization.vue';
import ReviewedOrganizationStages from '../components/ReviewedOrganizationStages.vue';
import TournamentHistoryComparison from '../components/TournamentHistoryComparison.vue';
import HistoryRefresh from '../components/HistoryRefresh.vue';

const route=useRoute(),router=useRouter(),cache=useQueryClient(),owner=computed(()=>accountAccess.value?.canManageLineups===true);
const tournament=computed(()=>String(route.params.id??''));
const options=ref<ReturnType<typeof TournamentRosterOptionsSchema.parse>>([]),teams=ref<ExpectedTeam[]>([]),prepared=ref<Record<string,TournamentTeamRolesPreparation>>({});
const overlaps=computed(()=>new Map(teams.value.map(team=>[team.providerTeamId,rosterOverlaps(teams.value,team)])));
const savedRoleRows=computed(()=>Object.fromEntries(Object.entries(prepared.value).flatMap(([id,team])=>{
 const saved=team.roleReadiness==='confirmed'?team.confirmedRoles:team.roleReadiness==='automatic'?team.automaticRoles?.lineup:undefined;
 if(!team.binding?.usable||!saved)return [];
 const names=new Map(team.binding.players.map(player=>[player.playerId,player.name]));
 if(saved.some(role=>!names.has(role.playerId)))return [];
 const rows=roleSortedRows(saved,role=>role.rolePos).map(role=>({...role,name:names.get(role.playerId)!}));
 return [[id,rows] as const];
})));
const selectedTournament=computed(()=>options.value.find(o=>o.id===tournament.value));
const missing=computed(()=>selectedTournament.value?.opponents.filter(o=>!teams.value.some(t=>t.providerTeamId===o.providerTeamId))??[]);
const matchesByTeam=computed(()=>{
 const result=new Map<string,{id:string;scheduledAt:string;label:string;needsRoleReview:boolean;roles:ReturnType<typeof matchRoleReadiness>|null}[]>();
 for(const match of selectedTournament.value?.matches??[]){
  const pairing=upcomingParticipants(match);
  const roles=owner.value&&pairing.complete?matchRoleReadiness(pairing.teams):null;
  for(const team of pairing.teams){
   const rows=result.get(team.providerTeamId)??[];
   if(rows.length===3)continue;
   rows.push({id:match.providerMatchId,scheduledAt:match.scheduledAt,label:pairing.label,needsRoleReview:!!roles&&roles.tone!=='success',roles});
   result.set(team.providerTeamId,rows);
  }
 }
 return result;
});
const errors=ref<Record<string,string>>({}),expanded=ref(''),pageError=ref(''),optionsError=ref(''),loadingOptions=ref(true),loading=ref(false);
const resetTeam=ref(''),savedTeam=ref(''),roleEditor=ref('');
const savedGeneral=ref('');
const editing=computed(()=>!!(expanded.value||roleEditor.value));
const editLoading=ref(''),editError=ref('');
let editRequest=0;
const hintsOutdated=ref<Record<string,boolean>>({});
const historyTeamIds=computed(()=>Object.fromEntries(Object.entries(prepared.value).map(([id,team])=>{
 const organization=team.historyOrganization;
 const historyTeamId=team.stageOrganization?.decision?.localTeamId??(organization?.status==='confirmed'?organization.localTeamId:
  team.binding?.usable&&team.binding.source.team?.provider==='opendota'?team.binding.teamId:undefined);
 return [id,historyTeamId];
})));
const source=ref(''),fresh=ref(false),rosterHash=ref('');
const organizationRequest=ref<{teamId:string;sequence:number}>();
const organizationRevision=ref(0);
const organizationEditors=computed(()=>new Set(teams.value.flatMap(({providerTeamId:id})=>{
 const team=prepared.value[id];
 return owner.value&&fresh.value&&!errors.value[id]&&team&&
  (team.historyOrganization||team.binding?.source.team?.provider!=='opendota')?[id]:[];
})));
function openOrganization(teamId:string){
 if(!organizationEditors.value.has(teamId))return;
 organizationRequest.value={teamId,sequence:(organizationRequest.value?.sequence??0)+1};
}
function matchRoleReadiness(opponents:UpcomingMatch['opponents']){
 const sides=opponents.map(opponent=>({opponent,preparation:prepared.value[opponent.providerTeamId]}));
 if(loading.value&&sides.some(({opponent,preparation})=>!preparation&&!errors.value[opponent.providerTeamId])){
  return {tone:'hint',messages:['Проверяем составы и роли…']};
 }
 const bindings=sides.flatMap(({preparation})=>preparation?.binding?.usable?[preparation.binding]:[]);
 const players=bindings.flatMap(binding=>binding.players);
 const numeric=sides.flatMap(s=>s.preparation?.accountPreparation?.players??s.preparation?.binding?.players??[]);
 if(numeric.length===10&&new Set(numeric.map(p=>p.accountId)).size!==10)return {tone:'warning',messages:['Проверьте составы обеих команд · аккаунты пересекаются']};
 if(bindings.length===2&&(bindings[0]!.teamId===bindings[1]!.teamId||
   new Set(players.map(p=>p.playerId)).size!==10||new Set(players.map(p=>p.accountId)).size!==10||
   new Set(players.map(p=>p.providerPlayerId)).size!==10)){
  return {tone:'warning',messages:['Проверьте составы обеих команд · сохранённые связи пересекаются']};
 }
 const unresolved=sides.flatMap(({opponent,preparation})=>{
  const name=upcomingTeamLabel(opponent);
  if(errors.value[opponent.providerTeamId])return ['Проверка недоступна · '+name];
  if(preparation?.accountPreparation)return preparation.accountPreparation.status==='ready'?[]:['Проверьте выбранную пятёрку · '+name];
  if(preparation?.status!=='ready'||!preparation.binding?.usable)return ['Проверьте состав · '+name];
  switch(preparation.roleReadiness){
   case 'confirmed':case 'automatic':return [];
   case 'lineup_changed':return ['Проверьте роли для новой пятёрки · '+name];
   case 'not_confirmed':return ['Роли ещё не подтверждены · '+name];
   default:return ['Проверка ролей недоступна · '+name];
  }
 });
 const automatic=sides.filter(s=>s.preparation?.roleReadiness==='automatic'||s.preparation?.accountPreparation?.basis==='statistical').map(s=>'Роли готовы автоматически · '+upcomingTeamLabel(s.opponent));
 return unresolved.length?{tone:'warning',messages:[...unresolved,...automatic]}:{tone:'success',messages:automatic.length?automatic:['Роли обеих команд подтверждены']};
}
const lifetime=new AbortController();
const qualifierOptions=ref<ReturnType<typeof ReviewedQualifierOptionsSchema.parse>>(),qualifierId=ref('');
const qualifierLoading=ref(false),qualifierError=ref('');
async function loadQualifiers(){
 if(qualifierOptions.value||qualifierLoading.value)return;
 qualifierLoading.value=true;qualifierError.value='';
 try{qualifierOptions.value=await readCatalog('upcoming/closed-qualifier-selections',ReviewedQualifierOptionsSchema,lifetime.signal);}
 catch{if(!lifetime.signal.aborted)qualifierError.value='Не удалось загрузить список квалификаций.';}
 finally{qualifierLoading.value=false;}
}
let controller=new AbortController();
onBeforeUnmount(()=>{lifetime.abort();controller.abort();});
const write=(body:object={})=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
const message=(e:unknown)=>e instanceof Error?e.message:'Не удалось получить данные.';
const teamPath=(id:string)=>`upcoming/tournaments/${tournament.value}/teams/${id}/catalogue`;
let pendingOptions:Promise<void>|null=null;
function list(){return pendingOptions??=loadOptions().finally(()=>{pendingOptions=null;});}
async function loadOptions(){
 loadingOptions.value=true;optionsError.value='';
 try{
  let rows=await readCatalog('upcoming/tournaments',TournamentRosterOptionsSchema,lifetime.signal);
  if(!rows.length&&owner.value){
   await readCatalog('upcoming/refresh',SchedulePageResponseSchema,lifetime.signal,write());
   rows=await readCatalog('upcoming/tournaments',TournamentRosterOptionsSchema,lifetime.signal);
  }
  options.value=rows;
  if(!tournament.value&&rows[0])await router.replace('/tournament-rosters/'+rows[0].id);
 }catch(e){if(!lifetime.signal.aborted)optionsError.value=message(e);}
 finally{loadingOptions.value=false;}
}
onMounted(list);
async function readPreparation(id:string,signal:AbortSignal,editSaved=false){
 const payload=editSaved?{editSaved:true}:fresh.value?{prepareHistory:true}:{};
 const value=await readCatalog(teamPath(id)+'/prepare',TournamentTeamRolesPreparationSchema,signal,write(payload));
 if(value.rosterSha256!==rosterHash.value)throw Error('Заявка изменилась. Обновите составы турнира.');
 return value;
}
async function prepare(id:string,signal:AbortSignal){
 delete errors.value[id];
 try{
  const value=await readPreparation(id,signal);
  if(signal.aborted)return;
  const history=value.history;
  if(history)cache.setQueryData<HistoryRefreshResponse>(['history-refresh',history.teamId],previous=>
   (previous?.run?.updatedAt??'')>(history.run?.updatedAt??'')?previous:history);
  prepared.value[id]=value.accountPreparation?{...value,status:value.accountPreparation.status==='ready'?'ready':'review'}:value;
 }catch(e){if(!signal.aborted)errors.value[id]=message(e);}
}
async function load(force=false){
 controller.abort();controller=new AbortController();const signal=controller.signal,id=tournament.value;
 expanded.value='';teams.value=[];prepared.value={};errors.value={};pageError.value='';source.value='';fresh.value=false;loading.value=!!id;
 editRequest++;editLoading.value='';editError.value='';
 resetTeam.value='';savedTeam.value='';roleEditor.value='';savedGeneral.value='';
 organizationRequest.value=undefined;
 hintsOutdated.value={};
 if(!id)return;
 try{
  const path='upcoming/tournaments/'+id;
  let roster=await readCatalog(path,UpcomingRostersResponseSchema,signal);
  if(owner.value&&roster.configured&&(force||!roster.snapshot)&&!roster.refreshing&&!roster.retryAt)
   roster=await readCatalog(path+'/refresh',UpcomingRostersResponseSchema,signal,write());
  if(signal.aborted)return;
  if(!roster.snapshot){pageError.value=roster.configured?'Заявки пока недоступны. Повторите загрузку позже.':'Источник расписания не настроен.';return;}
  source.value=roster.snapshot.source.fetchedAt;teams.value=roster.snapshot.data;rosterHash.value=roster.snapshot.source.payloadSha256;fresh.value=roster.status==='ready';
  if(owner.value){
   if(loadingOptions.value)await list();
   const firstMatch=new Map<string,number>();
   for(const match of selectedTournament.value?.matches??[])for(const team of match.opponents){
    const next=Date.parse(match.scheduledAt);
    firstMatch.set(team.providerTeamId,Math.min(next,firstMatch.get(team.providerTeamId)??Infinity));
   }
   const order=[...teams.value].sort((a,b)=>(firstMatch.get(a.providerTeamId)??Number.MAX_SAFE_INTEGER)-(firstMatch.get(b.providerTeamId)??Number.MAX_SAFE_INTEGER));
   for(const team of order){if(signal.aborted)return;await prepare(team.providerTeamId,signal);}
   if(!signal.aborted&&Object.values(prepared.value).some(t=>t.status==='ready'))await invalidateMatchCatalogues();
  }
 }catch(e){if(!signal.aborted)pageError.value=message(e);}
 finally{if(!signal.aborted)loading.value=false;}
}
watch(tournament,()=>load(),{immediate:true});
const ready=computed(()=>Object.values(prepared.value).filter(t=>t.status==='ready').length);
const review=computed(()=>Object.values(prepared.value).filter(t=>t.status==='review').length);
function select(event:Event){void router.push('/tournament-rosters/'+(event.target as HTMLSelectElement).value);}
function reviewMessage(team:TournamentTeamRolesPreparation){
 if(team.players.length>5)return `В заявке ${team.players.length} игроков. Выберите стартовую пятёрку.`;
 if(team.binding&&!team.binding.usable)return 'Сохранённая пятёрка или связи аккаунтов изменились.';
 const unlinked=team.players.filter(p=>p.status!=='linked').length;
 if(!unlinked&&team.players.some(p=>p.stageConfirmation))return 'Все пять аккаунтов подобраны. Проверьте состав и роли перед сохранением.';
 return unlinked?`Аккаунтов для проверки: ${unlinked} из ${team.players.length}.`:'Проверьте участие пятерых игроков в этой команде.';
}
async function loadSavedEditor(id:string){
 const request=++editRequest,signal=controller.signal;
 editLoading.value=id;editError.value='';
 try{
  const value=await readPreparation(id,signal,true);
  if(signal.aborted||request!==editRequest||expanded.value!==id)return;
  prepared.value[id]=value.accountPreparation?{...value,status:value.accountPreparation.status==='ready'?'ready':'review'}:value;
 }catch(e){if(!signal.aborted&&request===editRequest&&expanded.value===id)editError.value=message(e);}
 finally{if(request===editRequest)editLoading.value='';}
}
function toggleReview(id:string){
 editError.value='';
 if(expanded.value===id){expanded.value='';return;}
 savedTeam.value='';
 expanded.value=id;
 if(prepared.value[id]?.status==='ready'||prepared.value[id]?.accountPreparation)void loadSavedEditor(id);
}
function invalidateMatchCatalogues(){
 return Promise.all([cache.invalidateQueries({queryKey:['roster-catalogue']}),cache.invalidateQueries({queryKey:['roster-prepared']})]);
}
async function saved(id:string){
 savedTeam.value=id;expanded.value='';await prepare(id,controller.signal);await invalidateMatchCatalogues();
}
async function resetHistory(id:string){
 organizationRevision.value++;
 if(expanded.value===id)expanded.value='';
 delete prepared.value[id];
 resetTeam.value=id;
 delete hintsOutdated.value[id];
 await prepare(id,controller.signal);
}
async function stageHistoryChanged(id:string,organization:StageHistoryOrganization){
 const team=prepared.value[id];
 if(!team)return;
 team.stageOrganization=organization;
 delete team.historyComparison;
 await Promise.all([prepare(id,controller.signal),cache.invalidateQueries({queryKey:['compare','upcoming']})]);
}
async function confirmedHistory(id:string,organization:NonNullable<TournamentTeamRolesPreparation['historyOrganization']>){
 organizationRevision.value++;
 const team=prepared.value[id];
 if(!team)return;
 team.historyOrganization=organization;
 delete team.historyComparison;
 if(resetTeam.value===id)resetTeam.value='';
 if(expanded.value===id){
  if('basis' in organization)expanded.value='';
  else{hintsOutdated.value[id]=true;return;}
 }
 await prepare(id,controller.signal);
}
async function reloadHints(id:string){
 if(expanded.value===id)expanded.value='';
 delete hintsOutdated.value[id];
 await prepare(id,controller.signal);
 const teamId=prepared.value[id]?.binding?.teamId;
 if(teamId)await cache.invalidateQueries({queryKey:['owner-lineup-template',teamId]});
}
function historyFinished(id:string){
 if(expanded.value===id)hintsOutdated.value[id]=true;
 else void reloadHints(id);
}
</script>
<template>
 <main class="shell"><RouterLink to="/">← Личный кабинет</RouterLink>
  <h1>Составы турниров</h1>
  <p v-if="owner"><RouterLink to="/preparation">Подготовка команд · только нерешённые вопросы →</RouterLink></p>
  <p>Выберите турнир. Сервис проверит заявки всех участников и подставит сохранённые аккаунты в предстоящие встречи.</p>
  <ReviewedOrganizationStages/>
  <details v-if="owner" @toggle="($event.target as HTMLDetailsElement).open && loadQualifiers()">
   <summary>Завершённые квалификации</summary>
   <p v-if="qualifierLoading" role="status">Загружаем этапы…</p>
   <p v-if="qualifierError" role="alert">{{qualifierError}} <button @click="loadQualifiers">Повторить</button></p>
   <label v-if="qualifierOptions?.length">Закрытый отбор
    <select v-model="qualifierId"><option value="">Выберите этап</option><option v-for="o in qualifierOptions" :key="o.id" :value="o.id">{{o.label}}</option></select>
   </label>
   <p v-else-if="qualifierOptions">Проверенных списков пока нет.</p>
   <QualifierCollection v-if="qualifierId" :key="qualifierId" :tournament-id="qualifierId" label=""
    :organization-editors="new Set<string>()" :organization-revision="0" initial-open />
  </details>
  <label v-if="options.length">Турнир <select :value="tournament" @change="select"><option v-for="o in options" :key="o.id" :value="o.id">{{o.label}}</option></select></label>
  <p v-if="optionsError" role="alert">{{optionsError}} <button @click="list">Повторить</button></p>
  <p v-else-if="!options.length&&!loadingOptions&&!tournament">В расписании пока нет турниров. <RouterLink to="/upcoming">Открыть расписание</RouterLink></p>
  <section v-if="tournament" class="panel">
   <QualifierCollection v-if="owner&&selectedTournament" :key="tournament" :tournament-id="tournament" :label="selectedTournament.label"
    :organization-editors="organizationEditors" :organization-revision="organizationRevision" @edit-organization="openOrganization" />
   <button v-if="owner" type="button" :disabled="loading||editing" @click="load(true)">Обновить заявки</button>
   <p v-if="editing" class="hint">Обновить заявки можно после закрытия редакторов.</p>
   <p v-if="source" class="hint">Заявки PandaScore · {{dateLabel(source)}}</p>
   <p v-if="pageError" role="alert">{{pageError}}</p>
   <p v-else-if="source&&!fresh" class="hint">Показаны сохранённые заявки и роли. Для изменения пятёрок и ролей обновите заявки.</p>
   <p v-else-if="source&&!teams.length">Источник пока не опубликовал участников.</p>
   <p v-if="teams.length&&owner" role="status">Пятёрки готовы {{ready}} из {{teams.length+missing.length}} · требуют внимания {{review}}<span v-if="loading"> · проверяем заявки…</span></p>
   <p v-else-if="loading" role="status">Загружаем заявки…</p>
   <p v-if="!owner" class="hint">Подтверждать аккаунты может владелец.</p>
   <article v-for="team in teams" :key="team.providerTeamId" :class="{attention:prepared[team.providerTeamId]?.status==='review'||prepared[team.providerTeamId]?.status==='ready'&&!prepared[team.providerTeamId]?.accountPreparation&&!savedRoleRows[team.providerTeamId]||errors[team.providerTeamId]||prepared[team.providerTeamId]?.historyComparison?.registration.some(p=>p.status==='absent')}">
    <h2>{{team.name??'Команда '+team.providerTeamId}}</h2>
    <div v-if="overlaps.get(team.providerTeamId)?.length" class="warning">
     <strong>В PandaScore одни игроки указаны у нескольких команд</strong>
     <p v-for="other in overlaps.get(team.providerTeamId)" :key="other.providerTeamId">
      {{other.name??'Команда '+other.providerTeamId}} · {{other.players.map(p=>p.name??p.providerPlayerId).join(' · ')}}
     </p>
     <p v-if="prepared[team.providerTeamId]?.status==='ready'">Используется выбор владельца для этой заявки.</p>
     <p v-else>Автоподтверждение отключено. Сверьте пятёрку с картами турнира.</p>
    </div>
    <p v-if="prepared[team.providerTeamId]?.sharedAccounts" class="warning">Проверьте пятёрку с VPS · Steam32 {{prepared[team.providerTeamId]?.sharedAccounts?.map(p=>p.accountId).join(' · ')}}</p>
    <LineupSyncStatus v-if="owner&&prepared[team.providerTeamId]?.binding&&(prepared[team.providerTeamId]?.sharedRevision===undefined||prepared[team.providerTeamId]?.roleRevision)" :team-id="prepared[team.providerTeamId]!.binding!.teamId" :provider-team-id="team.providerTeamId" :tournament-id="tournament" :role-revision="prepared[team.providerTeamId]?.roleRevision" :binding-revision="prepared[team.providerTeamId]!.binding!.revision"/>
    <p v-if="savedTeam===team.providerTeamId" role="status">Аккаунты пятёрки сохранены.</p>
    <p v-if="resetTeam===team.providerTeamId" role="status">{{prepared[team.providerTeamId]&&!prepared[team.providerTeamId]?.historyOrganization?'Привязка отменена. Других предложений OpenDota по картам пока нет.':'Привязка отменена.'}}</p>
    <p v-if="hintsOutdated[team.providerTeamId]" role="status">
     История обновилась. Перечитайте подсказки, когда закончите проверку аккаунтов.
     <button type="button" @click="reloadHints(team.providerTeamId)">Перечитать подсказки</button>
    </p>
    <p v-if="errors[team.providerTeamId]" role="alert">{{errors[team.providerTeamId]}} <button @click="prepare(team.providerTeamId,controller.signal)">Повторить проверку</button></p>
    <template v-else-if="prepared[team.providerTeamId]?.accountPreparation">
     <AccountFiveReadiness :preparation="prepared[team.providerTeamId]!.accountPreparation!"/>
     <button v-if="fresh" type="button" :aria-expanded="expanded===team.providerTeamId" @click="toggleReview(team.providerTeamId)">{{expanded===team.providerTeamId?'Свернуть редактор':'Изменить пятёрку'}}</button>
     <p class="hint">Роли можно изменить в форме матча.</p>
    </template>
    <template v-else-if="prepared[team.providerTeamId]?.status==='ready'">
     <strong>{{prepared[team.providerTeamId]?.roleReadiness==='confirmed'&&savedRoleRows[team.providerTeamId]?'✓ Роли пятёрки подтверждены':prepared[team.providerTeamId]?.roleReadiness==='automatic'&&savedRoleRows[team.providerTeamId]?'✓ Роли сохранены автоматически':'✓ Аккаунты пятёрки готовы'}}</strong>
     <p v-if="prepared[team.providerTeamId]?.generalRolesConfirmedAt" class="hint">Общий шаблон владельца · {{dateLabel(prepared[team.providerTeamId]!.generalRolesConfirmedAt!)}}</p>
     <p v-else-if="prepared[team.providerTeamId]?.roleReadiness==='automatic'&&prepared[team.providerTeamId]?.automaticRoles" class="hint">{{prepared[team.providerTeamId]?.automaticRoles?.mapCount}} pro-карт этой пятёрки · {{dateLabel(prepared[team.providerTeamId]!.automaticRoles!.recordedAt)}}</p>
     <p v-else-if="!savedRoleRows[team.providerTeamId]" class="warning">{{prepared[team.providerTeamId]?.roleReadiness==='unavailable'?'Проверка ролей пока недоступна.':'Роли требуют проверки. Однозначной расстановки пока нет.'}}</p>
     <dl v-if="savedRoleRows[team.providerTeamId]" class="confirmed-roles" :aria-label="prepared[team.providerTeamId]?.confirmedRoles?'Подтверждённые роли':'Автоматически сохранённые роли'">
      <div v-for="player in savedRoleRows[team.providerTeamId]" :key="player.playerId" :data-role-player-id="player.playerId" :data-role-pos="player.rolePos">
       <dt>{{roleName(player.rolePos)}}</dt>
       <dd>{{player.name}}</dd>
      </div>
     </dl>
     <p v-else>{{prepared[team.providerTeamId]?.binding?.players.map(p=>p.name).join(' · ')}}</p>
     <span v-if="prepared[team.providerTeamId]?.binding?.source.selectionBasis" class="hint">Подготовлено автоматически по подтверждённым аккаунтам.</span>
     <button v-if="fresh&&!prepared[team.providerTeamId]?.historyComparison" type="button" :aria-expanded="expanded===team.providerTeamId"
      :disabled="editLoading===team.providerTeamId" @click="toggleReview(team.providerTeamId)">
      {{editLoading===team.providerTeamId?'Загружаем пятёрку…':expanded===team.providerTeamId?'Свернуть редактор':'Изменить пятёрку'}}
     </button>
     <button v-if="owner&&fresh&&prepared[team.providerTeamId]?.binding?.usable" type="button" :aria-expanded="roleEditor===team.providerTeamId"
      @click="roleEditor=roleEditor===team.providerTeamId?'':team.providerTeamId">{{roleEditor===team.providerTeamId?'Закрыть редактор ролей':savedRoleRows[team.providerTeamId]?'Изменить роли':'Назначить роли'}}</button>
     <p v-if="savedGeneral===team.providerTeamId&&!roleEditor" role="status">Общие роли сохранены на VPS. Если у заявки есть свои назначения, здесь показаны они.</p>
     <TournamentTeamRoles v-if="roleEditor===team.providerTeamId&&prepared[team.providerTeamId]?.binding?.usable" :key="prepared[team.providerTeamId]!.revision"
      :shared-revision="prepared[team.providerTeamId]?.binding?.source.tournamentId?undefined:prepared[team.providerTeamId]?.sharedRevision"
      :binding="prepared[team.providerTeamId]!.binding!" :tournament-id="tournament" @saved="savedGeneral=$event?team.providerTeamId:'';roleEditor='';prepare(team.providerTeamId,controller.signal)" />
    </template>
    <template v-else>
     <p>{{team.players.map(p=>p.name??p.providerPlayerId).join(' · ')||'Список игроков пуст'}}</p>
     <template v-if="prepared[team.providerTeamId]?.status==='review'">
      <strong>Требуется подтверждение</strong>
      <p>{{reviewMessage(prepared[team.providerTeamId]!)}}</p>
      <button v-if="fresh" :aria-expanded="expanded===team.providerTeamId" @click="toggleReview(team.providerTeamId)">{{expanded===team.providerTeamId?'Свернуть':'Проверить пятёрку'}}</button>
     </template>
     <strong v-else-if="team.players.length<5">Неполная заявка · {{team.players.length}} / 5</strong>
    </template>
    <TournamentHistoryComparison v-if="owner&&prepared[team.providerTeamId]?.historyComparison"
     :comparison="prepared[team.providerTeamId]!.historyComparison!"
     :editable="prepared[team.providerTeamId]?.status==='ready'&&!errors[team.providerTeamId]"
     :editor-open="expanded===team.providerTeamId" :editor-loading="editLoading===team.providerTeamId"
     @edit="toggleReview(team.providerTeamId)"/>
    <template v-if="owner&&expanded===team.providerTeamId&&!errors[team.providerTeamId]">
     <p v-if="editLoading===team.providerTeamId" role="status">Загружаем сохранённые аккаунты…</p>
     <template v-else-if="editError">
      <p role="alert">{{editError}}</p>
      <button type="button" @click="loadSavedEditor(team.providerTeamId)">Повторить загрузку</button>
     </template>
     <TournamentTeamReview v-else-if="prepared[team.providerTeamId]?.players.length" :team="prepared[team.providerTeamId]!"
      :name="team.name" :path="teamPath(team.providerTeamId)" @saved="saved(team.providerTeamId)" @reload="load()"/>
    </template>
    <p v-if="prepared[team.providerTeamId]?.historyQueueUnavailable" class="warning" role="status">Автоматическое обновление истории пока недоступно.</p>
    <HistoryRefresh v-if="owner&&historyTeamIds[team.providerTeamId]" :key="historyTeamIds[team.providerTeamId]"
     :team-id="historyTeamIds[team.providerTeamId]!" compact @finished="historyFinished(team.providerTeamId)"/>
    <TournamentStageOrganization v-if="prepared[team.providerTeamId]?.stageOrganization" :key="teamPath(team.providerTeamId)"
     :organization="prepared[team.providerTeamId]!.stageOrganization!" :path="teamPath(team.providerTeamId)" :roster-sha256="rosterHash"
     :editable="owner&&fresh" @changed="stageHistoryChanged(team.providerTeamId,$event)"/>
    <TournamentHistoryOrganization v-if="organizationEditors.has(team.providerTeamId)"
     :organization="prepared[team.providerTeamId]?.historyOrganization" :path="teamPath(team.providerTeamId)" :roster-sha256="rosterHash" :team-name="team.name??''"
     :open-request="organizationRequest?.teamId===team.providerTeamId?organizationRequest.sequence:0"
     @confirmed="confirmedHistory(team.providerTeamId,$event)" @reset="resetHistory(team.providerTeamId)"/>
    <section v-if="matchesByTeam.has(team.providerTeamId)" class="team-matches">
     <h3>Ближайшие матчи в расписании</h3>
     <ul>
      <li v-for="match in matchesByTeam.get(team.providerTeamId)" :key="match.id">
       {{moscowDateLabel(match.scheduledAt)}} · {{match.label}}
       <span v-for="notice in match.roles?.messages" :key="notice" class="role-status" :class="match.roles?.tone">{{notice}}</span>
       <RouterLink :to="{path:'/upcoming',query:{match:match.id}}"
        :aria-label="(match.needsRoleReview?'Проверить роли':'Открыть матч')+' — '+match.label">
        {{match.needsRoleReview?'Проверить роли':'Открыть матч'}}
       </RouterLink>
      </li>
     </ul>
    </section>
   </article>
   <article v-for="team in missing" :key="team.providerTeamId">
    <h2>{{team.name??'Команда '+team.providerTeamId}}</h2>
    <strong>{{source?'Состав отсутствует в заявках турнира':'Состав ещё не загружен'}}</strong>
   </article>
  </section>
  <RouterLink to="/upcoming">К предстоящим матчам →</RouterLink>
 </main>
</template>
<style scoped>
.shell{max-width:72rem;margin:auto}select{max-width:100%;margin-block:var(--space-3)}article{padding:var(--space-3);border-bottom:1px solid var(--color-border)}article h2{font-size:1.1rem;margin:0}article p{margin:.5rem 0}article.attention{border-inline-start:4px solid #e6ad45}article button{margin-inline:.75rem}article strong{display:inline-block}
.team-matches{margin-block:var(--space-3);overflow-wrap:anywhere}
.team-matches h3{font-size:1rem;margin-block-end:var(--space-2)}
.team-matches ul{padding-inline-start:var(--space-4)}
.team-matches li{margin-block:var(--space-2)}
.team-matches a{display:block}
.confirmed-roles{margin-block:var(--space-2) var(--space-3)}
.confirmed-roles div{display:grid;grid-template-columns:7rem minmax(0,1fr);gap:var(--space-2);margin-block:var(--space-1)}
.confirmed-roles dt{color:var(--color-muted)}
.confirmed-roles dd{margin:0;overflow-wrap:anywhere}
.role-status{display:block}
.role-status.success{color:var(--color-success)}
</style>
