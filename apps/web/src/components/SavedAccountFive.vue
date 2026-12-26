<script setup lang="ts">
import {computed,ref,onMounted,onBeforeUnmount,watch} from 'vue';
import {AccountFiveStateSchema,type AccountFive,type ResolvedAccountFive} from '../../../api/src/modules/upcoming/account-five-contract';
import {confirmAccountRoles,resolveSavedAccountFive,resolveAutomaticAccountFive,sameAccountRoles} from '../account-five';
import type {AccountRoleReport} from '../../../api/src/modules/upcoming/account-role-contract';
import {readCatalog,dateLabel} from '../catalog';
import {ownerAuth} from '../auth';
import AccountRoleSuggestions from './AccountRoleSuggestions.vue';
const props=defineProps<{path:string;label:string;disabled?:boolean;autoApply?:boolean;appliedRevision?:number}>();
const emit=defineEmits<{apply:[value:ResolvedAccountFive,roles:Record<string,number>,automatic:boolean];busy:[value:boolean];state:[value:'loading'|'present'|'none'|'unavailable']}>();
const current=ref<AccountFive|null>(null),loading=ref(false),error=ref(''),roles=ref<Record<string,number>>({});
const roleEdited=ref(false);
const preparing=ref(false),hint=ref<AccountRoleReport|null>(null),effective=ref<ResolvedAccountFive|null>(null);
const controller=new AbortController();onBeforeUnmount(()=>controller.abort());
const retry={text:'',id:''};
const roleNames=['Carry','Mid','Offlane','SemiSupport','Hard Support'];
const ready=computed(()=>!!current.value&&current.value.players.every(p=>Number.isInteger(roles.value[p.accountId])&&roles.value[p.accountId]!>=1&&roles.value[p.accountId]!<=5)&&new Set(current.value.players.map(p=>roles.value[p.accountId])).size===5);
const savedRoles=computed(()=>!!current.value&&sameAccountRoles(current.value,roles.value));
const applied=computed(()=>!!current.value&&props.appliedRevision===current.value.revision&&
 (savedRoles.value||!!effective.value&&effective.value.revision===current.value.revision&&sameAccountRoles(effective.value,roles.value)));
let automaticRevision:number|undefined;
let automaticAttempt='';
const post=(body:unknown)=>({method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify(body)});
async function load(){
 loading.value=true;automaticRevision=undefined;automaticAttempt='';hint.value=null;effective.value=null;emit('state','loading');error.value='';roleEdited.value=false;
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
function suggest(assignments:Record<string,number>,report:AccountRoleReport){
 if(roleEdited.value||current.value?.roles)return;
 roles.value=assignments;hint.value=report;
}
async function applySuggested(){
 const selected=current.value,report=hint.value;
 if(!selected||selected.roles||!report||roleEdited.value||!props.autoApply||props.disabled||loading.value||preparing.value)return;
 const attempt=selected.revision+':'+report.checkedAt;
 if(automaticAttempt===attempt)return;
 automaticAttempt=attempt;preparing.value=true;error.value='';
 const assignments={...roles.value};
 try{
  const resolved=await resolveAutomaticAccountFive(props.path,selected,assignments,report,controller.signal);
  if(controller.signal.aborted||current.value!==selected||roleEdited.value||!props.autoApply||props.disabled||
   selected.players.some(p=>roles.value[p.accountId]!==assignments[p.accountId]))return;
  effective.value=resolved;emit('apply',resolved,assignments,true);
 }catch(e){if(!controller.signal.aborted)error.value=e instanceof Error?e.message:'Не удалось применить автоматические роли.';}
 finally{preparing.value=false;}
}
watch(()=>[props.autoApply,props.disabled,current.value,hint.value,loading.value],()=>{void applySuggested();});
async function apply(){
 if(props.disabled||loading.value||preparing.value||!current.value||!ready.value)return;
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
   <p v-if="applied" role="status">{{effective?.automaticRoleReport&&!current.roles?'Роли применены автоматически по частоте pro-игр. Это оценка, которую можно исправить.':'Сохранённая пятёрка и роли применены.'}}</p>
   <p v-else-if="!current.roles">Пятёрка сохранена. Готовые роли применятся автоматически; при нехватке данных назначьте их вручную.</p>
   <fieldset :disabled="loading||preparing||disabled">
    <legend>Роли выбранных игроков</legend>
    <AccountRoleSuggestions v-if="!current.roles&&!loading" :key="current.revision" :path="path" :current="current" :assignments="roles" :edited="roleEdited" :disabled="disabled" @suggest="suggest" />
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
  <p v-if="loading||preparing" role="status">Подготавливаем сохранённую пятёрку…</p>
  <p v-if="error" role="alert">{{error}}</p>
  <button type="button" :disabled="loading||preparing||disabled" @click="load">Перечитать ожидаемую пятёрку</button>
 </section>
</template>
<style scoped>
label{display:block;margin-block:var(--space-2)}select{margin-left:var(--space-2)}
</style>
