<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from 'vue';
import {useRouter} from 'vue-router';
import {useQueryClient} from '@tanstack/vue-query';
import {ScenarioSnapshotSchema} from '@dota/contracts';
import {ownerAuth,accountAccess} from '../auth';
import {CatalogRequestError,readCatalog} from '../catalog';
import {createScenario} from '../scenario-creation';
import {readPendingLiveDraft,forgetPendingLiveDraft,liveDraftTabStorage} from '../live-draft-recovery';

const props=defineProps<{matchId:string}>();
const router=useRouter(),cache=useQueryClient();
const ownerId=ownerAuth.value?.owner.id??'';
const pending=ref(readPendingLiveDraft(liveDraftTabStorage(),ownerId,props.matchId));
const busy=ref(false),error=ref('');
const allowed=computed(()=>accountAccess.value?.canManageLineups===true&&ownerAuth.value?.owner.id===ownerId);
let disposed=false,controller:AbortController|undefined;
onBeforeUnmount(()=>{disposed=true;controller?.abort();});
async function recover(){
 const operation=pending.value;
 if(!operation||busy.value||!allowed.value)return;
 busy.value=true;error.value='';controller=new AbortController();
 try{
  let saved;
  try{saved=await readCatalog('scenarios/'+operation.id,ScenarioSnapshotSchema,controller.signal);}
  catch(e){
   if(!(e instanceof CatalogRequestError&&e.status===404))throw e;
   if(disposed||ownerAuth.value?.owner.id!==ownerId)return;
   saved=await createScenario(operation.id,operation.input,ownerAuth.value!.csrfToken);
  }
  if(disposed||ownerAuth.value?.owner.id!==ownerId)return;
  cache.setQueryData(['scenario',saved.id],saved);
  await cache.invalidateQueries({queryKey:['scenarios']});
  if(disposed)return;
  const path='/scenarios/'+saved.id+'/draft';
  await router.push({path,query:{from:'live'}});
  if(ownerAuth.value?.owner.id===ownerId&&router.currentRoute.value.path===path)
   forgetPendingLiveDraft(liveDraftTabStorage(),ownerId,props.matchId,operation.id);
 }catch(e){
  if(!disposed)error.value=e instanceof CatalogRequestError?e.message:'Не удалось восстановить карту. Повторите попытку.';
 }finally{busy.value=false;}
}
</script>
<template>
 <section v-if="pending" class="panel" aria-label="Восстановление Live-карты">
  <h2>Сохранение карты не подтверждено</h2>
  <p>Исходный драфт сохранён в этой вкладке. Восстановление проверит результат на сервере и при необходимости повторит исходное сохранение.</p>
  <p>Номер карты — {{pending.input.context.mapNumber??'не указан'}}.</p>
  <button type="button" :disabled="busy||!allowed" @click="recover">{{busy?'Восстановление…':'Восстановить карту'}}</button>
  <p v-if="error" role="alert" class="error">{{error}}</p>
 </section>
 <slot v-else />
</template>
