<script setup lang="ts">
import {computed,ref,onBeforeUnmount,onMounted,nextTick,watch} from 'vue';
import {RosterCatalogueBindingSchema,type RosterCatalogueBinding,type RosterCatalogueCandidate,type RecentFive} from '@dota/contracts';
import type {TournamentTeamRolesPreparation} from '../../../api/src/modules/catalog/lineup-templates-contract';
import {roleName} from '../role-suggestions';
import {rosterSearchStatus} from '../roster-preparation';
import RosterCataloguePicker from './RosterCataloguePicker.vue';
import AccountFivePanel from './AccountFivePanel.vue';
import TournamentMapFive from './TournamentMapFive.vue';
import SteamCheckProgress from './SteamCheckProgress.vue';
import {useSteamChecks} from '../steam-checks';
import {recentMatches,validMapFive} from '../tournament-map-five';
import {ownerAuth} from '../auth';
import {readCatalog,CatalogRequestError,dateLabel} from '../catalog';
import {AccountEvidenceSchema,type AccountEvidence,type AccountReviewTarget} from '../../../api/src/modules/upcoming/account-evidence-contract';

const props=defineProps<{team:TournamentTeamRolesPreparation;path:string;name:string|null;combined?:boolean}>();
type SaveScope='stage'|'general';
const emit=defineEmits<{saved:[scope:SaveScope,binding:RosterCatalogueBinding,roleRevision?:number,stageCheck?:string];accountsSaved:[binding:RosterCatalogueBinding];reload:[];saving:[value:boolean]}>();
const players=props.team.players;
const scopedDecision=Boolean(props.team.binding?.source.tournamentId||props.team.roleRevision);
const saveScope=ref<SaveScope>(props.combined&&(scopedDecision||players.some(p=>p.stageConfirmation))?'stage':'general');
const saved=props.team.binding?.usable?props.team.binding:null;
const editor=ref<HTMLFieldSetElement|null>(null);
onMounted(()=>{if(saved)editor.value?.focus();});
const savedAccounts=new Map(saved?.players.map(p=>[p.providerPlayerId,p.accountId]));
const selected=ref(saved?[...savedAccounts.keys()]:players.filter(p=>players.length===5||props.team.binding?.players.some(b=>b.providerPlayerId===p.providerPlayerId)).map(p=>p.providerPlayerId));
const initialRoles=props.team.confirmedRoles??props.team.automaticRoles?.lineup;
const roles=ref<Record<string,number>>(Object.fromEntries(players.map(p=>{
 const member=saved?.players.find(m=>m.providerPlayerId===p.providerPlayerId);
 return [p.providerPlayerId,initialRoles?.find(r=>r.playerId===member?.playerId)?.rolePos??0];
})));
function assign(id:string,event:Event){
 const next=Number((event.target as HTMLSelectElement).value);
 const previous=selected.value.find(other=>other!==id&&roles.value[other]===next);
 if(next&&previous)roles.value[previous]=roles.value[id]??0;
 roles.value[id]=next;
}
const positions=computed(()=>selected.value.map(providerPlayerId=>({providerPlayerId,rolePos:roles.value[providerPlayerId]??0})));
const assigned=computed(()=>new Set(positions.value.map(p=>p.rolePos).filter(Boolean)).size);
const accounts=ref<Record<string,RosterCatalogueCandidate|null>>(Object.fromEntries(players.map(p=>[p.providerPlayerId,
 (p.status==='suggested'||p.status==='linked')&&p.candidates.length===1&&!p.candidates[0]?.discovery?p.candidates[0]!:null])));
const attention=new Set(props.team.historyComparison?.registration.filter(p=>p.status!=='played').map(p=>p.providerPlayerId));
const canHideLinked=!!saved&&attention.size>0||!saved&&players.length===5;
const registry=ref(props.team.registrySha256),showLinked=ref(false),saving=ref(false),error=ref(''),conflict=ref(false);
const pickingMap=ref(false),draftMap=ref('');
const accountFiveSaving=ref(false);
const target=ref<AccountReviewTarget>();
const recent=ref<RecentFive>();
const {progress,fives,notice}=useSteamChecks(props,computed(()=>pickingMap.value||saving.value||conflict.value));
const recentOptions=computed(()=>fives.value?.map(five=>{
 const result=recentMatches(five,members.value);
 const unmatched=five.labels.filter(l=>(l.source==='profile'||l.source==='stratz')&&!result.assignments[l.accountId]&&
  !result.matches.some(m=>m.label.accountId===l.accountId));
 return {five,...result,unmatched};
}));
const labelSources={local:'Локальный каталог',map:'Карта OpenDota',detail:'Подробная карта OpenDota',registry:'Справочник OpenDota',profile:'Профиль OpenDota',steam_alias:'История ников Steam',stratz:'Профессиональный профиль STRATZ',professional_alias:'Псевдоним игрока'};
function reviewRecent(five:RecentFive){
 returnFocus=document.activeElement instanceof HTMLElement?document.activeElement:null;
 recent.value=five;
 pickingMap.value=true;
}
let returnFocus:HTMLElement|null=null;
function reviewSide(side:AccountReviewTarget){
 if(pickingMap.value||saving.value||conflict.value)return;
 returnFocus=document.activeElement instanceof HTMLElement?document.activeElement:null;
 target.value=side;
 pickingMap.value=true;
}
watch(pickingMap,open=>{
 if(open)return;
 target.value=undefined;
 recent.value=undefined;
 void nextTick(()=>{
  (returnFocus?.isConnected?returnFocus:editor.value)?.focus();
  returnFocus=null;
 });
});
const members=computed(()=>players.filter(p=>players.length>5||selected.value.includes(p.providerPlayerId)).map(p=>({
 id:p.providerPlayerId,name:p.name,locked:p.status==='linked'||savedAccounts.has(p.providerPlayerId),
 optional:!selected.value.includes(p.providerPlayerId),
 current:accounts.value[p.providerPlayerId]??null,candidates:p.candidates,conflict:p.status==='conflict'
})));
function applyMap(draft:Record<string,RosterCatalogueCandidate>,sha:string|null,mapId:string){
 if(saving.value||conflict.value||!pickingMap.value||
    !validMapFive(members.value,Object.entries(draft).map(([memberId,c])=>({memberId,accountId:c.id}))))return;
 observe(sha);
 if(conflict.value)return;
 accounts.value={...accounts.value,...draft};
 selected.value=members.value.filter(m=>draft[m.id]).map(m=>m.id);
 pickingMap.value=false;draftMap.value=mapId;error.value='';
}
function showPlayer(p:typeof players[number]){
 if(props.combined)return true;
 if(!canHideLinked||showLinked.value||p.status!=='linked')return true;
 return !!saved&&(attention.has(p.providerPlayerId)||!savedAccounts.has(p.providerPlayerId)||
  !selected.value.includes(p.providerPlayerId)||accounts.value[p.providerPlayerId]?.id!==savedAccounts.get(p.providerPlayerId));
}
function mapOptions(playerId:string){
 const taken=new Set(selected.value.filter(id=>id!==playerId).map(id=>accounts.value[id]?.id));
 return props.team.recentAccounts?.filter(row=>!taken.has(row.account.id))??[];
}
const organisation=ref<RosterCatalogueCandidate|null>(null);
const sourceTeam=props.team.binding?.source.team;
const pairs=computed(()=>players.filter(p=>selected.value.includes(p.providerPlayerId)).flatMap(p=>{
 const account=accounts.value[p.providerPlayerId];
 return account?[{providerPlayerId:p.providerPlayerId,accountId:account.id,localPlayerId:account.localPlayerId,profileSha256:account.profileSha256,linkToken:p.linkToken}]:[];
}));
const valid=computed(()=>selected.value.length===5&&pairs.value.length===5&&new Set(pairs.value.map(p=>p.accountId)).size===5&&!!(props.name||sourceTeam||organisation.value));
const unresolved=players.filter(p=>p.status!=='linked');
const quickReview=computed(()=>props.combined&&props.name?.trim()&&unresolved.length>0&&players.length===5&&
 !props.team.binding&&!props.team.revision&&!props.team.sharedRevision&&!props.team.sharedAccounts&&
 !props.team.generalRoleRevision&&!initialRoles&&!scopedDecision&&!assigned.value&&saveScope.value==='general'&&
 !organisation.value&&!draftMap.value&&players.every(p=>p.linkToken&&!p.stageConfirmation&&p.status!=='conflict'&&
   (p.status!=='linked'||accounts.value[p.providerPlayerId]?.id===p.candidates[0]?.id)));
const canConfirm=computed(()=>quickReview.value&&valid.value&&pairs.value.every(p=>p.localPlayerId&&!p.profileSha256&&
 !accounts.value[p.providerPlayerId]?.discovery));
watch(()=>pairs.value.map(p=>p.providerPlayerId+'='+p.accountId).join(','),()=>{draftMap.value='';},{flush:'sync'});
const changed=computed(()=>props.combined?assigned.value===5&&props.team.generalRoleRevision!==undefined:
 !saved||pairs.value.length!==savedAccounts.size||pairs.value.some(p=>savedAccounts.get(p.providerPlayerId)!==p.accountId));
const controller=new AbortController();
onBeforeUnmount(()=>controller.abort());
const visibleIds=ref<Record<string,string[]>>({});
const evidence=ref<AccountEvidence>(),checking=ref(false),failed=ref(false),retry=ref(0);
const requestIds=computed(()=>[...new Set(players.filter(showPlayer).flatMap(p=>visibleIds.value[p.providerPlayerId]??[]))].sort().join(','));
const leagueNotes={
 available:'',partial:'Часть составов неизвестна. Показаны только известные карты.',
 no_team:'Команда с таким названием в списке лиги не найдена.',
 ambiguous:'В лиге несколько команд с таким названием.',
 no_maps:'Список карт лиги пока пуст.',unavailable:'Список карт лиги сейчас недоступен.'
};
watch([requestIds,retry,()=>props.path,()=>props.team.rosterSha256],([key],previous,onCleanup)=>{
 const accounts=key?key.split(','):[];
 if(evidence.value&&previous[1]===retry.value&&previous[2]===props.path&&previous[3]===props.team.rosterSha256&&
   accounts.length&&accounts.every(id=>evidence.value!.items.some(i=>i.accountId===id)))return;
 evidence.value=undefined;failed.value=false;checking.value=!!accounts.length;
 if(!accounts.length)return;
 const pending=new AbortController();
 const timer=setTimeout(async()=>{
  try{
   const result=await readCatalog(props.path+'/account-evidence',AccountEvidenceSchema,pending.signal,{
    method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},
    body:JSON.stringify({rosterSha256:props.team.rosterSha256,accounts,includeSides:true,includeAppearances:true})});
   if(!pending.signal.aborted)evidence.value=result;
  }catch{if(!pending.signal.aborted)failed.value=true;}
  finally{if(!pending.signal.aborted)checking.value=false;}
 },100);
 onCleanup(()=>{clearTimeout(timer);pending.abort();});
},{flush:'post'});
let lastBody='',requestId='';
function observe(sha:string|null){if(sha&&registry.value&&sha!==registry.value){error.value='Каталог обновился. Перечитайте заявку.';conflict.value=true;}if(sha)registry.value=sha;}
async function save(accountsOnly=false){
 if(accountFiveSaving.value||pickingMap.value||!valid.value||(accountsOnly?!canConfirm.value:!changed.value)||saving.value||conflict.value)return;
 const withRoles=props.combined&&!accountsOnly;
 const registryNeeded=pairs.value.some(p=>!p.localPlayerId&&!p.profileSha256);
 const catalogue={providerTeamId:props.team.providerTeamId,teamId:sourceTeam?.externalTeamId??organisation.value?.id??props.team.providerTeamId,
  teamProvider:sourceTeam?.provider??(organisation.value?'opendota':'pandascore'),expectedRevision:props.team.revision,sharedRevision:props.team.sharedRevision,rosterSha256:props.team.rosterSha256,
  registrySha256:registryNeeded?registry.value:null,players:pairs.value,confirmedByOwner:true};
 const body=JSON.stringify(withRoles?{catalogue,roles:positions.value,
  ...(saveScope.value==='stage'?{saveScope:'stage',expectedRoleRevision:props.team.roleRevision??0}
    :{expectedRoleRevision:props.team.generalRoleRevision})}:catalogue);
 if(lastBody!==body){lastBody=body;requestId=crypto.randomUUID();}
 saving.value=true;emit('saving',true);error.value='';
 const payload=withRoles?{...JSON.parse(body),catalogue:{...catalogue,requestId}}:{...catalogue,requestId};
 try{
  let roleRevision:number|undefined;
  let stageCheck:string|undefined;
  const binding=await readCatalog(props.path+(accountsOnly?'/confirm-accounts':withRoles?'/save-five':'/apply'),RosterCatalogueBindingSchema,controller.signal,
   {method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(payload)},
   headers=>{
    const raw=headers.get('x-lineup-role-revision');
    if(raw&&/^[1-9]\d*$/.test(raw)&&Number.isSafeInteger(Number(raw)))roleRevision=Number(raw);
    const key=headers.get('x-lineup-stage-check');
    if(key&&/^[0-9a-f]{64}$/.test(key))stageCheck=key;
   });
  if(accountsOnly)emit('accountsSaved',binding);
  else emit('saved',saveScope.value,binding,roleRevision,stageCheck);
 }
 catch(e){error.value=e instanceof Error?e.message:'Не удалось сохранить пятёрку.';conflict.value=e instanceof CatalogRequestError&&e.status===409;}
 finally{saving.value=false;emit('saving',false);}
}
</script>
<template>
 <AccountFivePanel :key="path+team.rosterSha256" :path="path" :disabled="saving||conflict||pickingMap"
  :roster-sha="team.rosterSha256" :fives="fives??[]" @saving="value=>{accountFiveSaving=value;emit('saving',value);}"/>
 <details class="provider-editor" :open="!fives?.length">
 <summary>Заявка, роли и поиск аккаунтов</summary>
 <p class="hint">Сопоставление игроков заявки с профилями и редактирование её ролей. Состав по сыгранным картам выше хранится отдельно.</p>
 <TournamentMapFive v-if="pickingMap" :key="path+team.rosterSha256" :members="members" :registry="registry"
  :path="path" :team-name="name" :target="target" :recent="recent" @apply="applyMap" @cancel="pickingMap=false"/>
 <fieldset ref="editor" tabindex="-1" :disabled="accountFiveSaving||saving||conflict||pickingMap" v-show="!pickingMap">
  <legend>{{combined?'Игроки и роли':saved?'Редактирование сохранённой пятёрки':'Проверка заявки'}}</legend>
  <section v-if="quickReview" class="quick" aria-label="Проверка аккаунтов">
   <strong>Проверьте аккаунты · {{unresolved.length}} из 5</strong>
   <p class="hint">Сверьте ID игроков. Совпадение ника само по себе не подтверждает аккаунт.</p>
   <div v-for="p in unresolved" :key="p.providerPlayerId">
    <b>{{p.name??p.providerPlayerId}}</b>
    <template v-if="p.candidates.length>1">
     <label v-for="c in p.candidates" :key="c.id">
      <input type="radio" :name="'candidate-'+p.providerPlayerId" :disabled="!c.localPlayerId||c.discovery"
       :checked="accounts[p.providerPlayerId]?.id===c.id" @change="accounts[p.providerPlayerId]=c"/>
      {{c.name}} · ID {{c.id}}<span v-if="c.proMaps!==undefined"> · pro-карт {{c.proMaps}}</span>
      <span v-if="!c.localPlayerId||c.discovery"> · требуется проверка ниже</span>
     </label>
    </template>
    <template v-if="accounts[p.providerPlayerId] && (p.candidates.length<=1||!p.candidates.some(c=>c.id===accounts[p.providerPlayerId]?.id))">
     → {{accounts[p.providerPlayerId]?.name}} · ID {{accounts[p.providerPlayerId]?.id}}
     <span v-if="accounts[p.providerPlayerId]?.proMaps!==undefined"> · pro-карт {{accounts[p.providerPlayerId]?.proMaps}}</span>
    </template>
    <span v-else-if="!accounts[p.providerPlayerId]&&p.candidates.length<=1"> · {{p.candidates.length?'Проверьте профиль ниже':'Укажите профиль ниже'}}</span>
   </div>
   <p v-if="canConfirm" class="hint">Сохранится общая пятёрка для будущих матчей. Роли можно назначить отдельно.</p>
   <p v-else class="hint">Для быстрого подтверждения выберите пять разных проверенных аккаунтов. Поиск и редактирование доступны ниже.</p>
   <button type="button" :disabled="!canConfirm" @click="save(true)">{{saving?'Сохраняем…':'Подтвердить аккаунты'}}</button>
   <p v-if="error" role="alert">{{error}}</p>
  </section>
  <p v-if="team.recentAccounts?.[0]?.sharedRoster" class="hint">
   Подсказки из карт «{{team.recentAccounts[0].teamName}}» в OpenDota. Минимум на двух картах за эту команду вместе играли трое или больше подтверждённых участников заявки.
   <a :href="'https://www.opendota.com/matches/'+team.recentAccounts[0].matchId" target="_blank" rel="noopener noreferrer">Последняя карта</a>
  </p>
  <p v-if="players.length>5">В заявке {{players.length}} игроков. Можно сразу подобрать пятёрку по карте. Отмеченные игроки останутся в составе.</p>
  <p v-if="selected.length>5" role="alert">Снимите лишние отметки, чтобы осталось не больше пяти игроков.</p>
  <p v-if="team.recentFivesUnavailable" class="warning">Не удалось проверить недавние пятёрки. Доступен подбор по карте.</p>
  <p v-else-if="team.recentFiveSearch&&!recentOptions?.length" class="hint">
   За 30 дней в общем реестре по названию команды найдено карт с полным составом {{team.recentFiveSearch.eligibleMaps}}.
   Для подсказки нужны две карты с одной пятёркой. Можно подобрать состав по отдельной карте.
   Проверено {{dateLabel(team.recentFiveSearch.checkedAt)}}.
  </p>
  <section v-if="recentOptions?.length" aria-label="Недавние пятёрки">
   <strong>Повторяющиеся пятёрки за 30 дней</strong>
   <SteamCheckProgress v-if="progress" :progress="progress" :notice="notice"/>
   <p v-if="team.recentFivesByAccounts" class="hint">На одной стороне играли как минимум три подтверждённых участника заявки. Команда могла выступать под другим названием. Сверьте остальных игроков.</p>
   <p v-else class="hint">По названию команды в доступных лигах. Сверьте участников с заявкой.</p>
   <p v-if="recentOptions.length>1" class="warning">Есть разные составы. Проверьте замены.</p>
   <div v-for="{five,matches,assignments,unmatched,lastReview} in recentOptions" :key="five.map.mapId">
    <p v-if="five.map.status==='ready'">Карт вместе {{five.count}} · ID команды {{five.teamIds.join(', ')}} · лиги {{five.leagueIds.join(', ')}}<br/>
     <span v-if="team.recentFivesByAccounts">Название на карте · {{five.map.sides.find(s=>s.side===five.side)?.name||'не указано'}}<br/></span>
     Последняя карта {{five.map.mapId}} · {{dateLabel(five.map.startedAt)}} · {{five.map.source.provider==='valve'?'Valve':'OpenDota'}} · сверено {{dateLabel(five.checkedAt)}}</p>
    <ul v-if="matches.length">
     <li v-for="{member,label,conflict:disputed} in matches" :key="member.id+'-'+label.accountId+'-'+label.source">
      {{member.name}} · ID {{label.accountId}} · {{labelSources[label.source]}} {{label.mapId}} · {{dateLabel(label.observedAt)}}
      <span v-if="label.source==='steam_alias'" class="hint"> · проверьте, кому принадлежит аккаунт</span>
      <span v-if="label.source==='stratz'"> · {{label.name}} · ID команды {{label.profileTeamId||'не указан'}}</span>
      <span v-if="label.aliasProof"> · <a :href="label.aliasProof.source" target="_blank" rel="noopener noreferrer">{{label.aliasProof.professionalName}} на CyberScore</a>
       · <a v-if="label.aliasProof.valveTeamId" :href="'https://www.dota2.com/webapi/IDOTA2Teams/GetSingleTeamInfo/v001?team_id='+label.aliasProof.valveTeamId+'&get_dpc_info=true'" target="_blank" rel="noopener noreferrer">ID по Valve</a>
       <a v-else href="https://liquipedia.net/dota2/Module:IngameID/data" target="_blank" rel="noopener noreferrer">ID по Liquipedia</a></span>
      <small v-if="label.priorAppearance"><br/>Играл за ID {{label.priorAppearance.teamId}} на последней карте и ранее ·
       <a :href="'https://stratz.com/matches/'+label.priorAppearance.mapId" target="_blank" rel="noopener noreferrer">карта {{label.priorAppearance.mapId}}</a>
       · {{dateLabel(label.priorAppearance.startedAt)}}. Проверьте выбор перед сохранением.</small>
      <strong v-if="disputed" class="warning"> · спорное совпадение, проверьте аккаунт</strong>
     </li>
    </ul>
    <p v-for="label in unmatched" :key="label.accountId+label.source" class="hint">
     {{label.name}} · <a :href="(label.source==='stratz'?'https://stratz.com/players/':'https://www.opendota.com/players/')+label.accountId" target="_blank" rel="noopener noreferrer">ID {{label.accountId}}</a>
     · {{labelSources[label.source]}} · {{dateLabel(label.observedAt)}}. Ник не совпал с заявкой. Сверьте игрока вручную.
    </p>
    <p v-if="lastReview" class="warning">
     В заявке без аккаунта остался <strong>{{lastReview.member.name||lastReview.member.id}}</strong>.
     На карте без привязки остался {{lastReview.name||'аккаунт'}} (<a :href="'https://stratz.com/players/'+lastReview.accountId" target="_blank" rel="noopener noreferrer">STRATZ · ID {{lastReview.accountId}}</a>).
     Возможна замена. Проверьте профиль перед выбором.
    </p>
    <button type="button" :disabled="members.length<5||selected.length>5" @click="reviewRecent(five)">Сверить пятёрку · сопоставлено {{Object.keys(assignments).length}} из 5</button>
   </div>
  </section>
  <button type="button" :disabled="members.length<5||selected.length>5" @click="pickingMap=true">Подобрать по картам турнира</button>
  <p v-if="checking" role="status" class="hint">Сверяем аккаунты с картами…</p>
  <p v-else-if="failed" role="status" class="warning">Не удалось сверить карты аккаунтов.
   <button type="button" @click="retry++">Повторить сверку</button>
  </p>
  <div v-else-if="evidence" class="hint" aria-label="Источники карт аккаунтов">
   <p v-if="evidence.league.maps">Карты лиги · {{evidence.league.provider==='valve'?'Valve':'OpenDota'}} · {{evidence.league.maps}} · {{dateLabel(evidence.league.checkedAt)}}.
    <template v-if="name">Учитываем совпадение ID и названия «{{name}}». Оно не подтверждает личность.</template></p>
   <p v-if="leagueNotes[evidence.league.status]" class="warning">{{leagueNotes[evidence.league.status]}}</p>
   <p v-if="!evidence.league.maps&&evidence.items.some(i=>i.appearances?.length)">Подсказки по названию команды из других списков и архива не подтверждают состав на этот турнир.</p>
   <p v-if="evidence.appearancesIncomplete" class="warning">Часть данных об участии за команду недоступна.</p>
   <p>Pro-история аккаунта · {{evidence.archive==='included'?'локальная база и архив VPS':'локальная база'}} · {{dateLabel(evidence.checkedAt)}}.
    <template v-if="evidence.league.maps">Карты из списка лиги исключены.</template>
    <span v-if="evidence.archive==='unavailable'" class="warning"> Архив VPS недоступен.</span>
    Ноль означает, что карт в этих данных нет.</p>
   <button v-if="evidence.appearancesIncomplete||evidence.archive==='unavailable'||evidence.league.status==='unavailable'" type="button" @click="retry++">Повторить сверку</button>
  </div>
  <p v-if="draftMap" role="status">Аккаунты перенесены из карты {{draftMap}}. Проверьте выбор и подтвердите состав.</p>
  <template v-for="p in players" :key="'stage-'+p.providerPlayerId">
   <p v-if="p.stageConfirmation&&selected.includes(p.providerPlayerId)&&accounts[p.providerPlayerId]?.id===p.candidates[0]?.id" class="hint">
    {{p.name}} · ID {{accounts[p.providerPlayerId]?.id}} подобран для этого турнира по картам OpenDota.
    Карт {{p.stageConfirmation.mapIds.length}}, игровых дней {{p.stageConfirmation.days}}. Проверено {{dateLabel(p.stageConfirmation.checkedAt)}}.
   </p>
  </template>
  <RosterCataloguePicker v-if="!name&&!sourceTeam" v-model="organisation" :catalogue-path="path" label="Организация OpenDota" kind="teams" initial-query=""/>
  <label v-if="(combined||canHideLinked)&&players.some(p=>p.status==='linked')"><input v-model="showLinked" type="checkbox"/> {{combined?'Изменить подтверждённые аккаунты':'Показать подтверждённые аккаунты'}}</label>
  <div v-for="p in players" :key="p.providerPlayerId" v-show="showPlayer(p)" :class="{member:combined}">
   <label><input v-if="!combined||players.length>5" v-model="selected" type="checkbox" :value="p.providerPlayerId" @change="roles[p.providerPlayerId]=0"/> {{p.name??p.providerPlayerId}}</label>
   <select v-if="combined&&selected.includes(p.providerPlayerId)" :aria-label="'Роль '+(p.name??p.providerPlayerId)" :value="roles[p.providerPlayerId]" @change="assign(p.providerPlayerId,$event)">
    <option value="0">Выберите роль</option>
    <option v-for="pos in 5" :key="pos" :value="pos">{{pos}} · {{roleName(pos)}}</option>
   </select>
   <span v-if="combined&&p.status==='linked'" class="hint">ID {{accounts[p.providerPlayerId]?.id??'не выбран'}}</span>
   <span v-else-if="p.stageConfirmation"> · {{accounts[p.providerPlayerId]?.id===p.candidates[0]?.id?'Подобран по картам турнира':'Проверьте новый выбор'}}</span>
   <span v-else> · {{rosterSearchStatus(p)}}</span>
   <details v-if="selected.includes(p.providerPlayerId)&&p.status!=='linked'&&mapOptions(p.providerPlayerId).length" :open="!accounts[p.providerPlayerId]">
    <summary>Аккаунты из недавних pro-карт</summary>
    <p class="hint">До 10 последних локальных карт команды за 45 дней. Выберите аккаунт, если узнаёте игрока.</p>
    <ul><li v-for="hint in mapOptions(p.providerPlayerId)" :key="hint.account.id">
     <button type="button" :aria-pressed="accounts[p.providerPlayerId]?.id===hint.account.id" @click="accounts[p.providerPlayerId]=hint.account">{{hint.account.name}} · ID {{hint.account.id}}</button>
     {{hint.teamName}} · карт: {{hint.maps}} · <a :href="'https://www.opendota.com/matches/'+hint.matchId" target="_blank" rel="noopener noreferrer">{{new Date(hint.startedAt).toLocaleDateString('ru-RU')}}</a>
     <span v-if="hint.nameAtMatch&&hint.nameAtMatch!==hint.account.name"> · в карте {{hint.nameAtMatch}}</span>
    </li></ul>
   </details>
   <RosterCataloguePicker v-if="selected.includes(p.providerPlayerId)&&(!combined||p.status!=='linked'||showLinked||!accounts[p.providerPlayerId])" :model-value="accounts[p.providerPlayerId]??null" @update:model-value="accounts[p.providerPlayerId]=$event" kind="players" :catalogue-path="path" :label="'Аккаунт '+(p.name??p.providerPlayerId)" :initial-query="p.name??''" :suggestions="p.candidates" @source="observe"
    :evidence="evidence" @results="visibleIds[p.providerPlayerId]=$event" @review="reviewSide"/>
  </div>
  <p>Игроков выбрано {{selected.length}} / 5 · разных аккаунтов {{new Set(pairs.map(p=>p.accountId)).size}} / 5</p>
  <p v-if="new Set(pairs.map(p=>p.accountId)).size<pairs.length" class="warning">Один аккаунт выбран для нескольких игроков. Проверьте их ID.</p>
  <div v-if="combined">
   <p>Ролей назначено {{assigned}} / 5</p>
   <label>Где применять пятёрку и роли
    <select v-model="saveScope" :disabled="scopedDecision">
     <option value="stage">Только для этого этапа</option>
     <option value="general">Для будущих матчей команды</option>
    </select>
   </label>
   <p v-if="saveScope==='stage'" class="hint">Изменения действуют только на этом этапе. Общая пятёрка и роли останутся прежними.</p>
   <template v-else>
    <p v-if="team.sharedAccounts" class="warning">На VPS сохранены другие аккаунты. Проверьте замену общей пятёрки для будущих матчей.</p>
    <p class="hint">Общая пятёрка и роли будут сохранены {{team.sharedRevision!==undefined?'на VPS для обоих ПК':'на этом ПК'}} для будущих матчей. Отдельные решения турнира имеют приоритет.</p>
   </template>
  </div>
  <button type="button" :disabled="!valid||!changed" @click="save()">{{saving?'Сохраняем…':combined?'Сохранить пятёрку и роли':saved?'Сохранить изменения пятёрки':'Подтвердить пять аккаунтов'}}</button>
 </fieldset>
 <p v-if="error&&!quickReview" role="alert">{{error}}</p>
 <button v-if="conflict" type="button" @click="emit('reload')">Перечитать заявку</button>
 </details>
</template>
<style scoped>
.provider-editor{border:1px solid var(--color-border);border-radius:var(--radius-md);padding:var(--space-4)}
.provider-editor>summary{cursor:pointer;font-weight:600;padding-block:var(--space-2)}
.quick{border-inline-start:3px solid var(--color-border);padding-inline-start:var(--space-3)}
.quick div{margin-block:var(--space-3);overflow-wrap:anywhere}
.quick label{display:block;cursor:pointer}
.member{display:grid;grid-template-columns:minmax(9rem,1fr) minmax(12rem,1fr) minmax(10rem,2fr);align-items:center;gap:var(--space-3)}
.member>:nth-child(n+4){grid-column:1/-1}
.member label{font-weight:600;overflow-wrap:anywhere}
fieldset{min-width:0;border:1px solid var(--color-border);padding:var(--space-3)}label input{width:auto;min-height:0}fieldset>div{margin-block:var(--space-3)}
</style>
