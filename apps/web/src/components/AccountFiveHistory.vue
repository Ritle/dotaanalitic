<script setup lang="ts">
import {computed,ref,watch,onBeforeUnmount} from 'vue';
import type {AccountFive} from '../../../api/src/modules/upcoming/account-five-contract';
import {AccountFiveHistorySchema,type AccountFiveHistory} from '../../../api/src/modules/upcoming/account-five-history-contract';
import {readCatalog,dateLabel,CatalogRequestError} from '../catalog';
import {ownerAuth} from '../auth';
const props=defineProps<{path:string;selection:AccountFive}>();
const emit=defineEmits<{reload:[]}>();
const report=ref<AccountFiveHistory|null>(null),loading=ref(false),error=ref(''),stale=ref(false);
let controller:AbortController|undefined;
const excluded=computed(()=>report.value?.participation.leagues.filter(l=>l.tier==='excluded')??[]);
const unknown=computed(()=>report.value?.participation.leagues.some(l=>l.tier===null)??false);
const playerName=(id:string)=>props.selection.players.find(p=>p.accountId===id)?.name??id;
async function load(){
 controller?.abort();const request=new AbortController();controller=request;
 const revision=props.selection.revision;
 loading.value=true;report.value=null;error.value='';stale.value=false;
 try{
  const result=await readCatalog(props.path+'/account-five-history',AccountFiveHistorySchema,request.signal,{
   method:'POST',headers:{'content-type':'application/json','x-csrf-token':ownerAuth.value?.csrfToken??''},body:JSON.stringify({revision})});
  if(request.signal.aborted)return;
  if(result.revision!==props.selection.revision||result.archive.players.some(p=>!props.selection.players.some(s=>s.accountId===p.accountId)))throw Error('Состав изменился. Перечитайте историю.');
  report.value=result;
 }catch(e){if(!request.signal.aborted){error.value=e instanceof Error?e.message:'История сейчас недоступна.';stale.value=e instanceof CatalogRequestError&&e.status===409;}}
 finally{if(controller===request)loading.value=false;}
}
watch(()=>[props.path,props.selection],load,{immediate:true});
onBeforeUnmount(()=>controller?.abort());
</script>
<template>
 <section class="history" aria-label="История выбранной пятёрки" :aria-busy="loading">
  <header><h4>История пятёрки</h4><span class="muted">Последние 30 дней · все патчи</span></header>
  <p v-if="loading" role="status">Проверяем карты и общий архив…</p>
  <template v-else-if="report">
   <dl class="metrics">
    <div><dt>Найдены игры этим составом</dt><dd>{{report.participation.maps??'Нет данных'}}</dd>
     <small>{{report.participation.status==='partial'?'Часть источников недоступна':report.participation.status==='unavailable'?'Источник недоступен':'По участникам сыгранных карт'}}</small></div>
    <div><dt>Совместные карты в pro-архиве</dt><dd>{{report.archive.exactFiveMaps??'Нет данных'}}</dd>
     <small>{{report.archive.status==='ready'?'Загруженная профессиональная история':report.archive.status==='not_configured'?'Общий архив не подключён':'Общий архив недоступен'}}</small></div>
   </dl>
   <p v-if="report.archive.knownMapsImported!==null&&report.participation.maps" class="muted">Из найденных игр в pro-архив вошло {{report.archive.knownMapsImported}} из {{report.participation.maps}}.</p>
   <p v-if="excluded.length" class="notice">Автоматический pro-поиск пропускает
    <template v-for="(league,index) in excluded" :key="league.id">{{index?', ':''}}<a :href="'https://www.opendota.com/leagues/'+league.id" target="_blank" rel="noopener noreferrer">лигу {{league.id}}</a></template>.
    У OpenDota они помечены «excluded». Эта пометка сама по себе не доказывает любительский уровень турнира.</p>
   <p v-if="unknown" class="muted">Классификация части лиг недоступна. Причина отсутствия их карт в архиве пока не установлена.</p>
   <p v-if="report.archive.exactFiveMaps===0" class="notice">В архиве пока нет совместных pro-карт за этот период. Это не означает, что игроки раньше не играли вместе или не имеют опыта.</p>
   <p class="muted">Карты участия помогают проверить состав. Они не подтверждают роли или готовность данных для прогноза. Сохранённую пятёрку повторно подтверждать не нужно.</p>
   <details><summary>История игроков и источники</summary>
    <table><caption>Карты каждого аккаунта в общем pro-архиве за тот же период</caption>
     <thead><tr><th scope="col">Игрок</th><th scope="col">Карт</th></tr></thead>
     <tbody><tr v-for="p in report.archive.players" :key="p.accountId"><th scope="row">{{playerName(p.accountId)}}</th><td>{{p.maps??'Нет данных'}}</td></tr></tbody>
    </table>
    <p>Период: {{dateLabel(report.fromAt)}} — {{dateLabel(report.checkedAt)}}. Аккаунты учитываются независимо от организации; счётчики игроков не складываются.</p>
    <p>Источники участия: {{report.participation.sources.join(', ')||'недоступны'}}<template v-if="report.participation.observedAt"> · последнее наблюдение {{dateLabel(report.participation.observedAt)}}</template>.</p>
    <p v-for="league in report.participation.leagues" :key="league.id">OpenDota · лига {{league.id}} · {{league.tier??'классификация неизвестна'}}<template v-if="league.checkedAt"> · кэш проверен {{dateLabel(league.checkedAt)}}</template></p>
   </details>
   <p class="stamp">Проверено {{dateLabel(report.checkedAt)}} · редакция состава {{report.revision}}</p>
  </template>
  <p v-if="error" role="alert">{{error}}</p>
  <button v-if="!loading&&stale" type="button" class="refresh" @click="emit('reload')">Перечитать пятёрку</button>
  <button v-else-if="!loading" type="button" class="refresh" @click="load">Перечитать историю</button>
 </section>
</template>
<style scoped>
.history{margin-top:var(--space-6);padding-top:var(--space-4);border-top:1px solid var(--color-border)}
header{display:flex;justify-content:space-between;align-items:baseline;gap:var(--space-3);flex-wrap:wrap}h4{margin:0;font-size:1rem}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:var(--space-3);margin:var(--space-4) 0}
.metrics div{padding:var(--space-4);border:1px solid var(--color-border);border-radius:var(--radius-md)}
dt{font-size:.9rem}dd{font-size:1.55rem;font-weight:700;margin:var(--space-2) 0}small,.muted,.stamp{color:var(--color-muted);font-size:.85rem}
.notice{border-left:3px solid var(--color-warning);padding-left:var(--space-3);font-size:.9rem;line-height:1.6}
details{font-size:.85rem}summary{cursor:pointer}table{width:100%;margin-top:var(--space-3);border-collapse:collapse;text-align:left}caption{text-align:left;color:var(--color-muted);margin-bottom:var(--space-2)}th,td{padding:var(--space-2);border-bottom:1px solid var(--color-border)}
.stamp{margin-bottom:var(--space-2)}.refresh{font-size:.85rem}
</style>
