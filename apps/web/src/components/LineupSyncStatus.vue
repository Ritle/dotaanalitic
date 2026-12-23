<script lang="ts">
// One poller for the entire tournament page, even when it renders many team cards.
let subscribers=0;
let timer:ReturnType<typeof setInterval>|undefined;
</script>
<script setup lang="ts">
import {computed,watch,onMounted,onUnmounted} from 'vue';
import {useQuery,useQueryClient} from '@tanstack/vue-query';
import {SyncStatusSchema} from '../../../api/src/modules/lineup-sync/contract';
import {accountAccess} from '../auth';
import {readCatalog,dateLabel} from '../catalog';

const props=defineProps<{teamId:string;providerTeamId?:string;tournamentId?:string;roleRevision?:number;bindingRevision?:number}>();
const emit=defineEmits<{delivered:[value:boolean]}>();
const owner=computed(()=>accountAccess.value?.role==='owner');
const cache=useQueryClient();
const query=useQuery({queryKey:['lineup-sync'],enabled:owner,staleTime:1000,retry:false,
  queryFn:({signal})=>readCatalog('lineup-sync',SyncStatusSchema,signal)});
onMounted(()=>{
  if(++subscribers===1)timer=setInterval(()=>{
    if(document.visibilityState==='visible'&&accountAccess.value?.role==='owner'&&
      cache.getQueryData<{state:string}>(['lineup-sync'])?.state!=='disabled')
      void cache.refetchQueries({queryKey:['lineup-sync'],type:'active'},{cancelRefetch:false});
  },3000);
});
onUnmounted(()=>{if(--subscribers===0)clearInterval(timer);});
watch(()=>[props.roleRevision,props.bindingRevision],()=>{if(owner.value)void query.refetch();});
const message=computed(()=>{
  const data=query.data.value;
  if(query.isError.value)return 'Статус передачи на VPS недоступен.';
  if(!data)return 'Проверяем передачу на VPS…';
  if(data.state==='disabled')return 'Автоотправка на VPS на этом ПК отключена.';
  if(data.state==='retry')return 'Сохранено локально. Отправка на VPS повторится автоматически.';
  if(data.state==='conflict')return 'Конфликт при синхронизации. Сверьте составы на ПК и VPS.';
  if(data.state!=='synced'||!data.verifiedAt)return 'Ожидаем подтверждения VPS…';
  const matches=data.items.filter(i=>i.teamId===props.teamId&&i.tournamentId===props.tournamentId&&
    (!props.providerTeamId||props.providerTeamId===i.providerTeamId));
  const item=matches[0];
  if(!item||matches.length!==1)return props.tournamentId?'Для этой заявки ещё нет подтверждённой передачи в реестр VPS.':'Для отправки нужна однозначная привязка команды и игроков.';
  if((props.bindingRevision&&item.bindingRevision&&item.bindingRevision>props.bindingRevision)||
     (props.roleRevision&&item.roleRevision>props.roleRevision))
    return 'В реестре уже есть более новая версия. Проверьте актуальные состав и роли.';
  if((props.roleRevision&&item.roleRevision!==props.roleRevision)||(props.bindingRevision&&item.bindingRevision!==props.bindingRevision))
    return 'Редакции различаются. Ожидаем обновления…';
  if(item.state==='unverified')return 'Проверьте аккаунты игроков. Пятёрка не отправлена.';
  if(item.state==='roles')return 'Шаблон ролей передан в реестр VPS отдельно от заявок.';
  if(item.state==='separate')return 'Состав и роли для другой пятёрки переданы в реестр VPS раздельно.';
  if(item.state==='accounts')return 'Аккаунты переданы в реестр VPS. Подтвердите роли этой пятёрки.';
  return null;
});
watch(()=>message.value===null,delivered=>emit('delivered',delivered),{immediate:true});
</script>
<template><p v-if="owner" class="hint" role="status">{{message??('Передано в реестр VPS · '+dateLabel(query.data.value?.verifiedAt??null))}}</p></template>
