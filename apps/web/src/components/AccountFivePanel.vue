<script setup lang="ts">
import {computed,ref,onMounted,onBeforeUnmount} from 'vue';
import type {RecentFive} from '@dota/contracts';
import {AccountFiveStateSchema,type AccountFive} from '../../../api/src/modules/upcoming/account-five-contract';
import {readCatalog,dateLabel} from '../catalog';
import {ownerAuth} from '../auth';
const props=defineProps<{path:string;rosterSha:string;fives:RecentFive[];disabled?:boolean}>();
const emit=defineEmits<{saving:[value:boolean]}>();
const readyFives=computed(()=>props.fives.filter(f=>f.map.status==='ready'));
const current=ref<AccountFive|null>(null),loading=ref(true),busy=ref(false),error=ref(''),loaded=ref(false);
const controller=new AbortController();onBeforeUnmount(()=>controller.abort());
const post=(body:unknown)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
async function load(){
 loading.value=true;error.value='';
 try{const state=await readCatalog(props.path+'/account-five',AccountFiveStateSchema,controller.signal,post({}));
  if(!controller.signal.aborted){current.value=state.current;loaded.value=true;}}
 catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось прочитать состав.';}
 finally{loading.value=false;}
}
onMounted(load);
let lastBody='',requestId='';
async function save(five:RecentFive){
 if(props.disabled||!loaded.value||busy.value||loading.value)return;
 const body={expectedRevision:current.value?.revision??0,rosterSha256:props.rosterSha,
  mapId:five.map.mapId,side:five.side,mapSha256:five.map.source.payloadSha256,confirmedByOwner:true};
 const text=JSON.stringify(body);if(text!==lastBody){lastBody=text;requestId=crypto.randomUUID();}
 busy.value=true;emit('saving',true);error.value='';
 try{const state=await readCatalog(props.path+'/select-account-five',AccountFiveStateSchema,controller.signal,post({...body,requestId}));
  if(!controller.signal.aborted)current.value=state.current;}
 catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось сохранить состав.';}
 finally{busy.value=false;emit('saving',false);}
}
function name(five:RecentFive,id:string){
 const row=five.map.sides.find(s=>s.side===five.side)?.players?.find(p=>p.accountId===id);
 return row?.name||five.labels.find(l=>l.accountId===id&&!l.aliasProof&&l.source!=='steam_alias')?.name||row?.persona||id;
}
</script>
<template>
 <section aria-label="Ожидаемая пятёрка по сыгранным картам">
  <h3>Ожидаемая пятёрка по сыгранным картам</h3>
  <p>Выберите фактических участников. Несовпадение имени в заявке не мешает сохранить эту пятёрку. Возможную замену перед будущей игрой нужно проверить.</p>
  <p v-if="loading" role="status">Читаем сохранённый состав…</p>
  <template v-if="current">
   <strong>Сохранены пять аккаунтов · редакция {{current.revision}}</strong>
   <ul><li v-for="p in current.players" :key="p.accountId">{{p.name}} · ID {{p.accountId}}</li></ul>
   <p>{{dateLabel(current.recordedAt)}} · по карте {{current.map.id}} от {{dateLabel(current.map.startedAt)}}</p>
   <p class="hint">Это отдельный ожидаемый состав этапа. Связи игроков PandaScore и подтверждённые роли не изменены.</p>
  </template>
  <div v-for="five in readyFives" :key="five.map.mapId+'-'+five.side">
   <p>Карт вместе: {{five.count}} · последняя {{five.map.mapId}} · {{five.map.status==='ready'?dateLabel(five.map.startedAt):''}}</p>
   <ul><li v-for="p in five.map.sides.find(s=>s.side===five.side)?.players" :key="p.accountId">
    {{name(five,p.accountId)}} · <a :href="'https://www.dotabuff.com/esports/players/'+p.accountId" target="_blank" rel="noopener noreferrer">ID {{p.accountId}}</a>
   </li></ul>
   <button type="button" :disabled="disabled||!loaded||loading||busy||five.count<2" @click="save(five)">{{busy?'Сохраняем…':'Сохранить эту ожидаемую пятёрку'}}</button>
  </div>
  <p v-if="error" role="alert">{{error}}</p>
  <button v-if="error" type="button" :disabled="loading||busy" @click="load">Перечитать сохранённый состав</button>
 </section>
</template>
