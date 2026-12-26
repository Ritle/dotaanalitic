<script setup lang="ts">
import {computed,ref,onMounted,onBeforeUnmount,watch} from 'vue';
import {AccountFiveStateSchema,type AccountFive,type ResolvedAccountFive} from '../../../api/src/modules/upcoming/account-five-contract';
import {confirmAccountRoles,resolveSavedAccountFive,sameAccountRoles} from '../account-five';
import {readCatalog,dateLabel} from '../catalog';
import {ownerAuth} from '../auth';
import AccountRoleSuggestions from './AccountRoleSuggestions.vue';
const props=defineProps<{path:string;label:string;disabled?:boolean;autoApply?:boolean;appliedRevision?:number}>();
const emit=defineEmits<{apply:[value:ResolvedAccountFive,roles:Record<string,number>,automatic:boolean];busy:[value:boolean];state:[value:'loading'|'present'|'none'|'unavailable']}>();
const current=ref<AccountFive|null>(null),loading=ref(false),error=ref(''),roles=ref<Record<string,number>>({});
const roleEdited=ref(false);
const controller=new AbortController();onBeforeUnmount(()=>controller.abort());
const retry={text:'',id:''};
const roleNames=['Carry','Mid','Offlane','SemiSupport','Hard Support'];
const ready=computed(()=>!!current.value&&current.value.players.every(p=>Number.isInteger(roles.value[p.accountId])&&roles.value[p.accountId]!>=1&&roles.value[p.accountId]!<=5)&&new Set(current.value.players.map(p=>roles.value[p.accountId])).size===5);
const savedRoles=computed(()=>!!current.value&&sameAccountRoles(current.value,roles.value));
const applied=computed(()=>!!current.value&&props.appliedRevision===current.value.revision&&savedRoles.value);
let automaticRevision:number|undefined;
const post=(body:unknown)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
async function load(){
 loading.value=true;automaticRevision=undefined;emit('state','loading');error.value='';roleEdited.value=false;
 try{const state=await readCatalog(props.path+'/account-five',AccountFiveStateSchema,controller.signal,post({}));
  if(!controller.signal.aborted){current.value=state.current;roles.value=Object.fromEntries(state.current?.roles?.map(p=>[p.accountId,p.rolePos])??[]);retry.text='';emit('state',state.current?'present':'none');}}
 catch(e){if(!controller.signal.aborted){emit('state','unavailable');error.value=e instanceof Error?e.message:'Не удалось прочитать ожидаемую пятёрку.';}}
 finally{loading.value=false;}
}
onMounted(load);
// Reuse an existing owner decision. This path never confirms or guesses roles.
async function applySaved(){
 const selected=current.value;
 if(!selected||!savedRoles.value||!props.autoApply||props.disabled||loading.value||automaticRevision===selected.revision)return;
 automaticRevision=selected.revision;loading.value=true;error.value='';
 try{
  const resolved=await resolveSavedAccountFive(props.path,selected,controller.signal);
  if(controller.signal.aborted||current.value!==selected)return;
  if(!props.autoApply||props.disabled){automaticRevision=undefined;return;}
  if(resolved)emit('apply',resolved,Object.fromEntries(resolved.roles!.map(p=>[p.accountId,p.rolePos])),true);
 }catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось применить сохранённую пятёрку.';}
 finally{loading.value=false;}
}
watch(()=>[props.autoApply,props.disabled,current.value,loading.value],()=>{void applySaved();});
async function apply(){
 if(props.disabled||loading.value||!current.value||!ready.value)return;
 const assignments={...roles.value};loading.value=true;emit('busy',true);error.value='';
 try{
  const resolved=await confirmAccountRoles(props.path,current.value,assignments,retry,controller.signal);
  if(!controller.signal.aborted){current.value={...current.value,revision:resolved.revision,recordedAt:resolved.recordedAt,roles:resolved.roles};emit('busy',false);emit('apply',resolved,assignments,false);}
 }catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось подготовить записи игроков.';}
 finally{loading.value=false;emit('busy',false);}
}
</script>
<template>
 <section v-if="current||error" aria-label="Сохранённая пятёрка по картам">
  <h4>{{label}} · ожидаемая пятёрка по картам</h4>
  <template v-if="current">
   <p>Выбор владельца от {{dateLabel(current.recordedAt)}} · редакция {{current.revision}}.</p>
   <p v-if="applied" role="status">Сохранённая пятёрка и роли применены.</p>
   <p v-else-if="!current.roles">Пятёрка сохранена. Назначьте роли один раз — они сохранятся для следующих открытий матчей этого этапа.</p>
   <fieldset :disabled="loading||disabled">
    <legend>Роли выбранных игроков</legend>
    <AccountRoleSuggestions v-if="!current.roles&&!loading" :key="current.revision" :path="path" :current="current" :assignments="roles" :edited="roleEdited" :disabled="disabled" @suggest="roles=$event" />
    <label v-for="p in current.players" :key="p.accountId">{{p.name}} · ID {{p.accountId}}
     <select v-model.number="roles[p.accountId]" :aria-label="'Роль '+p.name" @change="roleEdited=true">
      <option :value="undefined" disabled>Выберите роль</option>
      <option v-for="(name,index) in roleNames" :key="index" :value="index+1">{{name}}</option>
     </select>
    </label>
    <p v-if="!ready">Нужны пять разных ролей. Порядок в карте не определяет позицию игрока.</p>
    <button v-if="!applied" type="button" :disabled="!ready" @click="apply">{{savedRoles?'Использовать сохранённую пятёрку':'Подтвердить роли и использовать пятёрку'}}</button>
   </fieldset>
  </template>
  <p v-if="loading" role="status">Подготавливаем сохранённую пятёрку…</p>
  <p v-if="error" role="alert">{{error}}</p>
  <button type="button" :disabled="loading||disabled" @click="load">Перечитать ожидаемую пятёрку</button>
 </section>
</template>
<style scoped>
label{display:block;margin-block:var(--space-2)}select{margin-left:var(--space-2)}
</style>
