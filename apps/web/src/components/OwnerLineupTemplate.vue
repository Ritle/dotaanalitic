<script setup lang="ts">
import LineupSyncStatus from './LineupSyncStatus.vue';
import {computed,ref,watch,onBeforeUnmount} from 'vue';
import {useQuery,useQueryClient} from '@tanstack/vue-query';
import {CatalogIdSchema} from '@dota/contracts';
import {FivePlayerIdsSchema,LineupTemplateSchema,LineupTemplateReportSchema,type LineupTemplateScope} from '../../../api/src/modules/catalog/lineup-templates-contract';
import {accountAccess,ownerAuth} from '../auth';
import {readCatalog,dateLabel,CatalogRequestError} from '../catalog';
import {templateLineup,applyOwnerTemplate,sameTemplateRoles} from '../owner-lineup-template';
import type {RoleMember} from '../role-suggestions';
const props=defineProps<{teamId:string;lineup:RoleMember[];slot?:'A'|'B';preserveManual:boolean;scope?:LineupTemplateScope;reviewedRevision?:number}>();
const emit=defineEmits<{apply:[lineup:RoleMember[]]}>(),cache=useQueryClient();
const ids=computed(()=>props.lineup.map(p=>p.playerId).sort());
const valid=computed(()=>CatalogIdSchema.safeParse(props.teamId).success&&FivePlayerIdsSchema.safeParse(ids.value).success);
const scopeKey=computed(()=>JSON.stringify(props.scope??null));
const key=computed(()=>['owner-lineup-template',props.teamId,ids.value.join(','),scopeKey.value]);
const queryParams=computed(()=>new URLSearchParams({playerIds:ids.value.join(','),...(props.scope?{tournamentId:props.scope.tournamentId,providerTeamId:props.scope.providerTeamId,bindingRevision:String(props.scope.bindingRevision)}:{})}));
const query=useQuery({queryKey:key,enabled:valid,staleTime:60_000,refetchOnWindowFocus:false,refetchOnReconnect:false,
 queryFn:({signal})=>readCatalog(`teams/${props.teamId}/lineup-template?${queryParams.value}`,LineupTemplateReportSchema,signal)});
const current=computed(()=>query.data.value?.current),saving=ref(false),needsReview=ref(false),failure=ref('');
const shared=computed(()=>query.data.value?.shared);
const reviewed=ref(props.reviewedRevision);
const changed=computed(()=>reviewed.value!==undefined&&!!query.data.value&&reviewed.value!==shared.value?.revision);
const ready=computed(()=>valid.value&&!changed.value&&!query.isPending.value&&!query.isFetching.value&&!query.isError.value&&!needsReview.value&&!saving.value);
const matching=computed(()=>!!(props.scope||!shared.value)&&!!applyOwnerTemplate(props.teamId,props.lineup,current.value));
const automatic=computed(()=>query.data.value?.automatic);
const general=computed(()=>shared.value?.roles?{teamId:props.teamId,...shared.value.roles}:query.data.value?.general);
const effective=computed(()=>matching.value?current.value:applyOwnerTemplate(props.teamId,props.lineup,general.value)?general.value:automatic.value);
let applied='',pending:{text:string;id:string}|null=null,disposed=false;onBeforeUnmount(()=>{disposed=true;});
watch([effective,ready,()=>props.preserveManual,()=>ids.value.join(','),()=>props.teamId],()=>{
 if(props.preserveManual||!ready.value||!effective.value)return;
 const rows=applyOwnerTemplate(props.teamId,props.lineup,effective.value),stamp=JSON.stringify(effective.value);
 if(rows&&applied!==stamp){applied=stamp;emit('apply',rows);}
},{immediate:true});
async function reread(){
 const result=await query.refetch();
 if(result.isError)return;
 if(reviewed.value!==undefined&&result.data?.shared)reviewed.value=result.data.shared.revision;
 needsReview.value=false;failure.value='';pending=null;
}
async function saveReviewed(){
 if(accountAccess.value?.role!=='owner')throw Error('Сохранять пятёрки и роли может только владелец.');
 const reviewedTeam=props.teamId,reviewedRows=JSON.stringify(templateLineup(props.lineup)),reviewedScope=scopeKey.value;
 if(query.isPending.value||query.isFetching.value)await query.refetch({cancelRefetch:false});
 if(disposed||props.teamId!==reviewedTeam||scopeKey.value!==reviewedScope||JSON.stringify(templateLineup(props.lineup))!==reviewedRows)throw Error('Выбранная пятёрка или заявка изменилась. Проверьте её заново.');
 if(!ready.value)throw Error('Дождитесь чтения шаблона; при ошибке перечитайте его и подтвердите выбор заново.');
 const lineup=templateLineup(props.lineup);if(!lineup)throw Error('Нужны пять разных игроков и роли 1–5.');
 if(matching.value&&sameTemplateRoles(props.teamId,props.lineup,current.value))return current.value!;
 const teamId=props.teamId,queryKey=[...key.value],raw={expectedRevision:current.value?.revision??0,lineup,confirmedByOwner:true,
  ...(props.scope?{scope:{...props.scope}}:{sharedRevision:shared.value?.revision})};
 const text=JSON.stringify([teamId,raw]);if(pending?.text!==text)pending={text,id:crypto.randomUUID()};saving.value=true;failure.value='';
 try{
  const saved=await readCatalog(`teams/${teamId}/lineup-template`,LineupTemplateSchema,new AbortController().signal,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify({...raw,requestId:pending.id})});
  if(disposed||teamId!==props.teamId||scopeKey.value!==reviewedScope)throw Error('Выбранная команда или заявка изменилась. Проверьте состав заново.');
  const previous=query.data.value,history=[saved,...(previous?.history??[]).filter(r=>r.revision!==saved.revision)];
  cache.setQueryData(queryKey,{...previous,teamId,current:saved,history:history.slice(0,20),hasMore:!!previous?.hasMore||history.length>20});
  if(!props.scope&&previous?.shared)await query.refetch();
  void cache.invalidateQueries({predicate:q=>q.queryKey[0]==='owner-lineup-template'&&q.queryKey[1]===teamId&&JSON.stringify(q.queryKey)!==JSON.stringify(queryKey)});
  pending=null;return saved;
 }catch(e){failure.value=e instanceof Error?e.message:'Не удалось сохранить шаблон владельца.';if(e instanceof CatalogRequestError&&e.status===409){needsReview.value=true;pending=null;}throw e;}
 finally{saving.value=false;}
}
const confirmed=computed(()=>ready.value&&sameTemplateRoles(props.teamId,props.lineup,!props.scope&&shared.value?general.value:current.value));
defineExpose({ready,confirmed,saveReviewed});
</script>
<template>
 <section class="owner-template" :aria-label="slot?`Шаблон владельца ${slot}`:'Сохранение ролей'">
  <strong v-if="slot">{{scope?'Роли заявки турнира':'Шаблон владельца'}} · {{slot}}</strong>
  <p v-if="scope" class="hint">Роли сохраняются для этой заявки. Общий шаблон команды остаётся прежним.</p>
  <p v-if="query.isFetching.value" role="status">Читаем сохранённые назначения…</p>
  <template v-else-if="slot&&matching&&current">
   <LineupSyncStatus :team-id="teamId" :role-revision="current.revision" :tournament-id="scope?.tournamentId" :provider-team-id="scope?.providerTeamId" :binding-revision="scope?.bindingRevision"/>
   <p class="hint">Подтвердил {{current.confirmedBy.login}} · {{dateLabel(current.confirmedAt)}} · редакция {{current.revision}}</p>
   <p v-if="sameTemplateRoles(teamId,lineup,current)" class="hint">Ожидаемые роли владельца подставлены.</p>
   <p v-else class="hint">Ожидаемые роли изменены. Сохраните их общим подтверждением пятёрок.</p>
  </template>
  <p v-else-if="general&&applyOwnerTemplate(teamId,lineup,general)" class="hint">Общие роли владельца · {{dateLabel(general.confirmedAt)}}</p>
  <p v-else-if="slot&&automatic" class="hint">Роли сохранены автоматически · {{automatic.mapCount}} pro-карт этой пятёрки.</p>
  <p v-else-if="slot&&!query.isError.value" class="hint">{{scope?'Роли этой заявки ещё не подтверждены. Проверьте назначения и подтвердите пятёрки.':current?'Шаблон сохранён для другой пятёрки. Новый состав должен проверить владелец.':'Сохранённого шаблона ещё нет. Владелец сохранит назначения общим подтверждением пятёрок.'}}</p>
  <p v-if="slot&&accountAccess?.role!=='owner'" class="hint">Просмотр назначений владельца. Изменять и подтверждать их может только владелец.</p>
  <p v-if="query.error.value||failure||changed" role="alert" class="error">{{failure||query.error.value?.message||'Общий шаблон изменился. Перечитайте его и проверьте роли перед сохранением.'}} <button type="button" :disabled="saving||query.isFetching.value" @click="reread">{{slot?`Перечитать шаблон ${slot}`:'Перечитать шаблон'}}</button></p>
 </section>
</template>
<style scoped>.owner-template{margin-top:var(--space-3);border-top:1px solid var(--color-border);padding-top:var(--space-3);overflow-wrap:anywhere}p{margin-block:var(--space-2)}</style>
