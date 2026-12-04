import {z} from 'zod';

const Count=z.number().int().nonnegative();
const Totals=z.object({
  series:Count,correct:Count,incorrect:Count,pending:Count,skipped:Count,excluded:Count,evaluated:Count,
  accuracy:z.number().min(0).max(1).nullable(),
  brierScore:z.number().min(0).max(1).nullable(),brierBaseline:z.literal(0.25).nullable()
}).strict();

export const ResearchBO3SummarySchema=z.object({
  candidateId:z.string().min(1),
  specSha256:z.string().regex(/^[a-f0-9]{64}$/),
  latestEvidenceAt:z.iso.datetime().nullable(),
  total:Totals,
  byLineup:z.object({matched:Totals,account_difference:Totals,unconfirmed:Totals}).strict(),
  matches:z.array(z.object({
    meetingId:z.string().regex(/^\d+$/),teams:z.string().min(1),
    status:z.enum(['correct','incorrect','pending','skipped','excluded']),
    lineup:z.enum(['matched','account_difference','unconfirmed']),
    favorite:z.string().nullable(),favoriteProbability:z.number().gt(0.5).max(1).nullable(),
    winner:z.string().nullable(),reasons:z.array(z.string()),
    score:z.object({teamA:Count.max(2),teamB:Count.max(2)}).strict()
      .refine(s=>(s.teamA===2)!==(s.teamB===2)).nullable(),
    verifiedAt:z.iso.datetime().nullable(),
    orderMethod:z.enum(['map_durations','opendota_intervals']).nullable(),
    receiptProgress:z.object({received:Count,required:z.number().int().min(2).max(3)}).strict()
      .refine(p=>p.received<=p.required).nullable()
  }).strict())
}).strict();

export const ResearchBO3ResponseSchema=z.discriminatedUnion('status',[
  z.object({status:z.literal('available'),summary:ResearchBO3SummarySchema}).strict(),
  z.object({status:z.literal('unavailable'),reason:z.enum(['not_configured','source_unavailable'])}).strict()
]);

export const researchBO3Statuses={correct:'Верно',incorrect:'Ошибка',pending:'Ожидает проверки',skipped:'Без прогноза',excluded:'Исключён'};
const reasons: Partial<Record<string,string>>={not_started:'Серия ещё не началась',running:'Серия идёт',postponed:'Серия перенесена',
  canceled:'Серия отменена',cancelled:'Серия отменена',AWAITING_OBSERVATION:'Журнал ещё не получил наблюдение',
  MEETING_MISSING:'Встреча отсутствует в источнике',INSUFFICIENT_PLAYER_HISTORY:'Не хватило истории игроков',
  native_result_pending:'Ожидается результат Valve',graph_pending:'Ожидается сетка Valve',
  graph_before_provider_completion:'Ожидается снимок Valve после завершения серии',
  team_binding_missing:'Нет привязки команд к Valve',pair_ambiguous:'Источники не дают однозначной пары',
  binding_conflict:'Расхождение при сопоставлении серии',map_results_conflict:'Расхождение результатов карт',
  map_order_unconfirmed:'Источники ещё не подтвердили порядок карт',
  native_clock_conflict:'Расхождение времени карты в Valve',fallback_detail_conflict:'Расхождение в резервном протоколе карты',
  first_map_detail_pending:'Ожидается протокол карты 1',first_map_binding_conflict:'Источники расходятся по первой карте',
  VALVE_CHECK_PENDING:'Ожидается сверка с Valve',
  SERIES_SCOPE_CHANGED:'Изменился формат или этап',SERIES_TECHNICAL_OR_ADVANTAGE:'Технический итог или фора',
  WITNESS_MISSING:'Время фиксации прогноза неизвестно',NOT_BEFORE_FIRST_MAP:'Прогноз зафиксирован после начала карты 1 или в момент старта',
  NOT_BEFORE_SCHEDULE:'Прогноз зафиксирован после времени в расписании или в момент старта',
  NO_FAVORITE:'Вероятности равны',VERDICT_UNAVAILABLE:'Не удалось определить вердикт',
  MULTIPLE_PAIRINGS:'Один ID относится к разным парам',SCORE_SKIPPED:'Модель пропустила расчёт'};
export const researchBO3Methods={opendota_intervals:'Интервалы OpenDota',map_durations:'Длительности карт'};

export function researchBO3Reason(reason:string){
  return Object.hasOwn(reasons,reason)?reasons[reason]:reason;
}
