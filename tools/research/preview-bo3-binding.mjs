import {parseArgs} from 'node:util';
import {loadBindingArchive,defaultArchive} from './load-bo3-binding-archive.mjs';
import {previewBo3Binding} from './bo3-binding-preview.mjs';

function run() {
  const {values,positionals}=parseArgs({allowPositionals:true,options:{
    archive:{type:'string',default:defaultArchive},json:{type:'boolean'}
  }});
  if(positionals.length!==1 || !/^[1-9]\d{0,18}$/.test(positionals[0]))
    throw new Error('Укажите ID встречи. Формат команды: preview-bo3-binding.mjs ID [--archive файл.json] [--json]');
  const report=previewBo3Binding(positionals[0],loadBindingArchive(values.archive));
  if(values.json) { console.log(JSON.stringify(report,null,2));return; }
  const descriptions={
    SERIES_NOT_FINISHED:'В сохранённой квитанции серия ещё не завершена.',
    RESULT_RECEIPT_MISSING:'В архиве нет квитанции результата PandaScore.',RESULT_RECEIPT_INVALID:'Квитанция PandaScore повреждена.',
    ROSTER_MISSING:'Нет подтверждённой до старта пятёрки.',ROSTER_OWNER_AMBIGUOUS:'Нашлись решения нескольких владельцев.',
    ROSTER_UNVERIFIED:'Аккаунты не подтверждены.',PRESTART_SCHEDULE_MISSING:'Нет снимка расписания до старта.',
    SCHEDULE_INVALID:'Снимок расписания повреждён.',SCHEDULE_SCOPE_CONFLICT:'Турнир или формат в расписании изменился.',
    SERIES_CANDIDATE_AMBIGUOUS:'Для встречи есть несколько кандидатов OpenDota.',SERIES_CANDIDATE_MISSING:'Нет кандидата в перечне серий.',
    SERIES_CANDIDATE_CONFLICT:'Серия отнесена к разным встречам.',EDITION_MAPPING_UNRESOLVED:'Нет однозначного соответствия издания лиге OpenDota.',
    MAP_COUNT_MISMATCH:'Число архивных карт расходится с числом сыгранных игр.',MAP_METADATA_INVALID:'Некорректны лига, формат или время карты.',
    MAP_SERIES_CONFLICT:'Архив относит одну карту к разным сериям.',
    MAP_INTERVAL_AMBIGUOUS:'Интервалу игры соответствует несколько карт.',MAP_METADATA_MISSING:'Нет карты с подходящим интервалом.',
    MAP_ORDER_CONFLICT:'Порядок карт расходится между источниками.',DETAIL_AMBIGUOUS:'У карты несколько подробных ответов.',
    DETAIL_MISSING:'Нет подробного ответа OpenDota по карте.',DETAIL_HASH_MISMATCH:'Подробный ответ не прошёл сверку контрольной суммы.',
    DETAIL_METADATA_CONFLICT:'Подробный ответ расходится с метаданными карты.',TEAM_ROSTER_UNRESOLVED:'Аккаунты стороны не удалось сопоставить с пятёркой.',
    ORGANIZATION_CONFLICT:'Свидетельства указывают на разные организации.',MAP_TEAM_ID_CONFLICT:'Расходятся ID команды на карте.',
    MAP_SLOTS_INVALID:'Слоты или аккаунты игроков карты не подтверждены.',TEAM_SIDES_CONFLICT:'Стороны карты определены неоднозначно.',
    MAP_WINNER_CONFLICT:'Победители карты в двух источниках расходятся.'
  };
  const message=code=>descriptions[code]??('Проверка результата PandaScore: '+code);
  console.log('Встреча '+report.fixture+' · '+(report.status==='ready_for_review'?'готова к проверке привязки':'привязка требует уточнения'));
  if(report.candidateSeriesId) console.log('Серия OpenDota '+report.candidateSeriesId);
  for(const t of report.teams) console.log((t.name??'Команда')+' · PandaScore '+t.providerTeamId+' · OpenDota '+(t.openDotaTeamId??'—')+
    (t.matchedMaps?' · пятёрка совпала на '+t.matchedMaps+' из '+report.maps.length+' карт':'')+
    (!t.openDotaTeamId && t.organizationId?' · ID организации в каталоге '+t.organizationId:'')+
    (t.reason?' · '+message(t.reason):''));
  for(const m of report.maps) console.log('Карта '+m.position+' · PandaScore '+m.providerGameId+' · OpenDota '+(m.openDotaMatchId??'—')+
    (m.reason?' · '+message(m.reason):m.winnerTeamId?' · победитель '+(report.teams.find(t=>t.providerTeamId===m.winnerTeamId)?.name??m.winnerTeamId):''));
  for(const reason of report.reasons) console.log('• '+message(reason));
  if(report.bindingSha256) console.log('SHA-256 привязки '+report.bindingSha256);
}
try {run();} catch(error) {
  console.error(error instanceof SyntaxError?'Некорректный JSON в архиве.':error.message);
  process.exitCode=1;
}
