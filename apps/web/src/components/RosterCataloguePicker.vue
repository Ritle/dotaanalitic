<script setup lang="ts">
import {ref,computed,watch,onBeforeUnmount} from 'vue';
import {RosterCatalogueSearchResultSchema,type RosterCatalogueCandidate} from '@dota/contracts';
import {readCatalog,dateLabel} from '../catalog';
import {ownerAuth} from '../auth';
import {preferredHistoryCandidate} from '../roster-preparation';
import type {AccountEvidence,AccountReviewTarget} from '../../../api/src/modules/upcoming/account-evidence-contract';
import AccountMapCounts from './AccountMapCounts.vue';
const props=defineProps<{matchId?:string;cataloguePath?:string;kind:'teams'|'players';label:string;initialQuery:string;suggestions?:RosterCatalogueCandidate[];evidence?:AccountEvidence}>();
const searchPath=computed(()=>(props.cataloguePath??`upcoming/${props.matchId}/catalogue`)+'/search');
const model=defineModel<RosterCatalogueCandidate|null>({required:true}),emit=defineEmits<{source:[sha:string|null];results:[accounts:string[]];review:[target:AccountReviewTarget]}>();
const query=ref(props.initialQuery),items=ref<RosterCatalogueCandidate[]|null>(null),busy=ref(false),error=ref(''),fetchedAt=ref('');
const displayed=computed(()=>items.value??props.suggestions??null);
if(props.kind==='players'){
 watch(()=>[...(displayed.value??[]),model.value].flatMap(p=>p?[p.id]:[]),ids=>emit('results',ids),{immediate:true});
 onBeforeUnmount(()=>emit('results',[]));
}
const preferred=computed(()=>displayed.value&&displayed.value.length>1?preferredHistoryCandidate(displayed.value):null);
const searchedName=ref('');
const normalize=(value:string)=>value.trim().normalize('NFKC').toLowerCase();
function matchedAlias(item:RosterCatalogueCandidate){
 const key=normalize(items.value?searchedName.value:props.initialQuery);
 return key&&normalize(item.name)!==key?item.aliases?.find(name=>normalize(name)===key):undefined;
}
async function choose(item:RosterCatalogueCandidate){if(!item.discovery){model.value=item;return;}busy.value=true;error.value='';
 try{const r=await readCatalog(searchPath.value,RosterCatalogueSearchResultSchema,new AbortController().signal,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify({kind:'players',query:item.id})});
  emit('source',r.registrySha256===undefined?r.payloadSha256:r.registrySha256);const verified=r.items.find(p=>p.id===item.id&&!p.discovery);if(!verified)throw Error('Не удалось проверить числовой профиль.');model.value=verified;
 }catch(e){error.value=e instanceof Error?e.message:'Профиль недоступен.';}finally{busy.value=false;}
}
async function search(){if(busy.value||!query.value.trim())return;
 busy.value=true;error.value='';const term=query.value;
 try{const r=await readCatalog(searchPath.value,RosterCatalogueSearchResultSchema,new AbortController().signal,{method:'POST',
  headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify({kind:props.kind,query:term})});
  if(props.kind==='players'){
   emit('source',r.registrySha256===undefined?r.payloadSha256:r.registrySha256);
  }
  searchedName.value=term;items.value=r.items;fetchedAt.value=r.fetchedAt;if(r.warning)error.value='Часть источников недоступна. Показаны доступные кандидаты; повторите поиск позже.';
 }catch(e){items.value=null;fetchedAt.value='';error.value=e instanceof Error?e.message:'Не удалось найти запись.';}finally{busy.value=false;}
}
</script>
<template>
 <section class="source-picker" :aria-label="label">
  <label>{{label}}<input v-model="query" type="search" maxlength="200" @keydown.enter.prevent="search" /></label>
  <p v-if="kind==='players'" class="hint">Поиск по нику, ID аккаунта или ссылке STRATZ, OpenDota, Dotabuff, Steam. Если игрока нет в каталоге, вставьте ссылку на его профиль.</p>
  <button type="button" :disabled="busy||!query.trim()" @click="search">{{busy?'Поиск…':'Найти в каталогах'}}</button>
  <p v-if="model" class="selected">Выбрано: {{model.name}} · ID {{model.id}}</p>
  <AccountMapCounts v-if="evidence&&model&&!displayed?.some(p=>p.id===model?.id)" :evidence="evidence" :id="model.id" @review="emit('review',$event)"/>
  <p v-if="model?.localPlayerId" class="hint">Локальный игрок {{model.localPlayerId}}<template v-if="!evidence&&model.proMaps!==undefined"> · pro-карт: {{model.proMaps}}</template> · известные ники: {{model.aliases?.join(', ')||'нет'}}. {{model.observedAt?`Проверка аккаунта: ${dateLabel(model.observedAt)}`:''}}</p>
  <p v-if="fetchedAt" class="hint">Поиск: {{dateLabel(fetchedAt)}}. До 25 результатов.</p>
  <p v-if="displayed?.length===0">{{kind==='teams'?'Команда не найдена в загруженном справочнике. Попробуйте тег или числовой ID команды OpenDota.':'Совпадений нет. Попробуйте другой ник, числовой ID или ссылку STRATZ на профиль игрока.'}}</p>
  <p v-if="kind==='players'&&displayed&&displayed.length>1" class="hint">Найдено несколько аккаунтов. Сверьте ID перед подтверждением.</p>
  <ul v-if="displayed?.length"><li v-for="item in displayed" :key="item.id">
   <button type="button" :disabled="busy" :aria-pressed="model?.id===item.id" @click="choose(item)">{{item.name}} · ID {{item.id}}</button>
   <span v-if="kind==='players'&&matchedAlias(item)" class="hint">Совпадение по нику «{{matchedAlias(item)}}»</span>
   <span v-if="kind==='players'&&!item.localPlayerId&&!item.discovery&&!item.profileSha256" class="hint">Каталог OpenDota</span>
   <span v-if="item.reason" class="hint">{{item.reason}}</span>
   <span v-if="item.liquipedia" class="hint">
    <a href="https://liquipedia.net/dota2/Module:IngameID/data" target="_blank" rel="noopener noreferrer">Liquipedia</a>
    · <a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noopener noreferrer">CC BY-SA 3.0</a>
    · сверено {{dateLabel(item.liquipedia.checkedAt)}}. Профессиональный ник может отличаться от имени в Steam.
    <template v-if="item.discovery">При выборе проверим профиль по ID.</template>
   </span>
   <AccountMapCounts v-if="evidence" :evidence="evidence" :id="item.id" @review="emit('review',$event)"/>
   <span v-else-if="kind==='players'&&item.proMaps!==undefined" class="hint">Локальные pro-карты: {{item.proMaps}}<span v-if="item.proMaps===0"> · история может быть ещё не загружена</span></span>
   <span v-else-if="kind==='players'" class="hint">Локальная pro-история не проверена.</span>
   <span v-if="!evidence&&preferred?.id===item.id" class="hint">Предложен по наличию pro-истории. Проверьте соответствие игроку.</span>
   <span v-if="kind==='players'" class="hint">Команда в источнике: {{item.teamName??'не указана'}}{{item.teamId?` · ID ${item.teamId}`:''}}</span>
   <span v-if="item.profileSha256" class="hint">Аккаунт проверен по отдельному профилю OpenDota. Профиль не подтверждает участие в матче.</span>
  </li></ul>
  <p v-if="error" class="error" role="alert">{{error}}</p>
 </section>
</template>
<style scoped>
.source-picker{margin-block:var(--space-3);overflow-wrap:anywhere}label{display:block}.source-picker ul{padding-left:var(--space-4)}li{margin-block:var(--space-2)}li button{max-width:100%;white-space:normal}li span{display:block}.selected{font-weight:600}input{min-width:0;max-width:100%}
</style>
