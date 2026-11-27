import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {namedArchiveRows} from './bo3-archive-dump.mjs';
import {previewBo3Binding,sha} from './bo3-binding-preview.mjs';

function run() {
  const {values,positionals}=parseArgs({allowPositionals:true,options:{
    archive:{type:'string',default:'tools/research/bo3-binding-archive.json'},json:{type:'boolean'}
  }});
  if(positionals.length!==1 || !/^[1-9]\d{0,18}$/.test(positionals[0]))
    throw new Error('Укажите ID встречи. Формат команды: preview-bo3-binding.mjs ID [--archive файл.json] [--json]');
  const manifestBytes=readFileSync(values.archive);
  const manifest=JSON.parse(manifestBytes);
  if(manifest.format!=='bo3-binding-archive-v1') throw new Error('Неизвестный формат архива.');
  function verified(file) {
    const bytes=readFileSync(file.path);
    if(sha(bytes)!==file.sha256) throw new Error('Контрольная сумма файла изменилась: '+file.path);
    return bytes;
  }
  verified(manifest.dump);
  const aliasAudit=JSON.parse(verified(manifest.aliases));
  const metadata=JSON.parse(verified(manifest.metadata));
  if(aliasAudit.format!=='s3-09-bo3-2026-candidate-audit-v1' || metadata.format!=='bo3-historical-map-metadata-v1')
    throw new Error('Неизвестный формат перечня серий или карт.');
  const details=[],detailFiles=[];
  for(const file of manifest.details) {
    try { details.push(...JSON.parse(verified(file)));detailFiles.push(file.sha256); }
    catch(error) { if(error.code!=='ENOENT') throw error; }
  }
  const rows=name=>namedArchiveRows(manifest.dump.path,name);
  const report=previewBo3Binding(positionals[0],{receipts:rows('journal_provider_result_receipts'),
    bindings:rows('expected_roster_catalogue_bindings'),teams:rows('teams'),schedules:rows('upcoming_source_observations'),
    aliases:aliasAudit.pandaAliases,metadata:metadata.rows,scopes:manifest.scopes,details,
    evidence:{manifestSha256:sha(manifestBytes),dumpSha256:manifest.dump.sha256,metadataSha256:manifest.metadata.sha256,
      aliasesSha256:manifest.aliases.sha256,detailFiles}});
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
}
try {run();} catch(error) {
  console.error(error instanceof SyntaxError?'Некорректный JSON в архиве.':error.message);
  process.exitCode=1;
}
