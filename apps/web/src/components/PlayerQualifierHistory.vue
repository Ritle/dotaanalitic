<script setup lang="ts">
import {computed} from 'vue';
import {useQuery} from '@tanstack/vue-query';
import {PlayerQualifierHistorySchema,type PlayerQualifierVerification} from '@dota/contracts';
import {ownerAuth} from '../auth';
import {dateLabel,readCatalog} from '../catalog';

const props=defineProps<{id:string}>();
const sourceNames:Record<PlayerQualifierVerification,string>={stratz:'STRATZ',valve_replay:'реплеи Valve'};
function sourceLabel(sources:PlayerQualifierVerification[]=['stratz']){
  return ['OpenDota',...sources.map(source=>sourceNames[source])].join(' · ');
}
const {data,isPending,isError,refetch}=useQuery({
  queryKey:computed(()=>['catalog','player-qualifiers',props.id]),
  enabled:computed(()=>!!ownerAuth.value),
  queryFn:({signal})=>readCatalog(`players/${encodeURIComponent(props.id)}/qualifier-history`,PlayerQualifierHistorySchema,signal),
});
</script>

<template>
  <section class="panel" aria-labelledby="qualifier-history-title">
    <h2 id="qualifier-history-title">Дополнительные карты турниров и квалификаций</h2>
    <p v-if="isPending" role="status">Загружаем турнирную историю…</p>
    <p v-else-if="isError" role="alert">
      Не удалось загрузить турнирную историю. <button type="button" @click="refetch()">Повторить</button>
    </p>
    <template v-else-if="data">
      <p v-if="!data.stages.length">В доступных данных нет подтверждённых дополнительных карт.</p>
      <template v-else>
        <p class="hint">Сведения на {{dateLabel(data.snapshotAt)}}</p>
        <div class="table-scroll">
          <table>
            <thead><tr><th scope="col">Турнир и этап</th><th scope="col">Карт</th><th scope="col">Период игр</th><th scope="col">Источники</th><th scope="col">Проверено</th></tr></thead>
            <tbody>
              <tr v-for="stage in data.stages" :key="stage.tournamentId+':'+stage.leagueId">
                <th scope="row">{{stage.stage}}</th>
                <td>{{stage.maps}}</td>
                <td>{{dateLabel(stage.firstAt)}}<template v-if="stage.firstAt!==stage.lastAt"> — {{dateLabel(stage.lastAt)}}</template></td>
                <td>{{sourceLabel(stage.verificationSources)}}</td>
                <td>{{dateLabel(stage.reviewedAt)}}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </template>
  </section>
</template>
