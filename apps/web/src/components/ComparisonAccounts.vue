<script setup lang="ts">
import {computed,ref} from 'vue';
import {useQuery,useQueryClient} from '@tanstack/vue-query';
import {ComparisonAccountsSchema} from '../../../api/src/modules/catalog/comparison-accounts-contract';
import {ownerAuth,accountAccess} from '../auth';
import {readCatalog,dateLabel} from '../catalog';

const props=defineProps<{id:string}>();
const path=computed(()=>`players/${props.id}/comparison-accounts`);
const client=useQueryClient();
const {data,error,refetch}=useQuery({queryKey:computed(()=>['comparison-accounts',props.id]),
  queryFn:({signal})=>readCatalog(path.value,ComparisonAccountsSchema,signal)});
const account=ref(''),source=ref(''),pending=ref(false),message=ref(''),failure=ref('');
async function save(revokeId?:string){
  if(pending.value||!data.value||!ownerAuth.value)return;
  pending.value=true; message.value=''; failure.value='';
  try{
    const result=await readCatalog(`players/${data.value.primary.id}/comparison-accounts`,ComparisonAccountsSchema,new AbortController().signal,{
      method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':ownerAuth.value.csrfToken},
      body:JSON.stringify(revokeId?{revokeId}:{accountId:account.value.trim(),sourceUrl:source.value.trim()})});
    client.setQueryData(['comparison-accounts',result.primary.id],result);
    await Promise.all(['comparison-accounts','compare'].map(key=>client.invalidateQueries({queryKey:[key]})));
    account.value='';source.value='';message.value=revokeId?'Связь снята.':'Связь подтверждена.';
  }catch(e){failure.value=e instanceof Error?e.message:'Не удалось сохранить связь.';}
  finally{pending.value=false;}
}
</script>
<template>
  <section aria-label="Аккаунты игрока для сравнения команд">
    <h3>Аккаунты для сравнения команд</h3>
    <p v-if="error" role="alert">{{error.message}} <button type="button" @click="refetch()">Повторить</button></p>
    <template v-else-if="data">
      <p>Основной профиль · <RouterLink :to="`/players/${data.primary.id}`">{{data.primary.name}}</RouterLink> · Steam32 {{data.primary.accountId??'неизвестен'}}</p>
      <ul v-if="data.links.length"><li v-for="link in data.links" :key="link.id">
        {{link.name}} · Steam32 {{link.accountId}} · подтверждён {{dateLabel(link.confirmedAt)}}
        <a :href="link.sourceUrl" target="_blank" rel="noopener noreferrer">Источник</a>
        <button v-if="accountAccess?.canManageLineups" type="button" :disabled="pending" @click="save(link.id)">Снять связь</button>
      </li></ul>
      <details v-if="accountAccess?.canManageLineups && data.primary.accountId"><summary>Добавить аккаунт игрока</summary>
        <p>Укажите аккаунт из локального каталога и источник, который связывает оба аккаунта с одним человеком. Сравнение пятёрок учтёт его профессиональные карты.</p>
        <form @submit.prevent="save()"><label>Дополнительный Steam32<input v-model="account" required inputmode="numeric" pattern="[1-9][0-9]{0,9}" maxlength="10"></label>
          <label>Ссылка на подтверждение<input v-model="source" required type="url" pattern="https://.+" maxlength="512"></label>
          <button :disabled="pending" type="submit">Подтвердить связь</button>
        </form>
      </details>
      <p v-if="message" role="status">{{message}}</p><p v-if="failure" class="error" role="alert">{{failure}}</p>
    </template>
    <p v-else role="status">Загружаем аккаунты…</p>
  </section>
</template>
