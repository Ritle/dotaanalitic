# S1-08 — проверенная регистрация серий

**6 декабря · интеграция чтения подтверждённой стороны.** Патч ПК2 `8d26d88` перенесён с учётом чтения квалификаций игроков в текущем репозитории. Карточка команды и очное сравнение заполняют отсутствующую сторону по согласованному послематчевому свидетельству, если обе организации существуют в каталоге и доступные записи совпадают. Стороны исходного протокола имеют приоритет. Непроверенные, будущие и противоречивые свидетельства не дополняют карту. Синтетическая регрессия проверяет оба маршрута, конфликт и сохранение исходных полей. Прошли 17 интеграционных и 19 модульных тестов, сборка общих пакетов и проверка типов. Следующий шаг — повторить ACL r5 через API текущей ветки на изолированной копии.

**6 декабря · проверка ACL r5 через API на ПК1.** В изолированной копии штатный API из переданного коммита `8b7dded7` показал у Cloud Dawning девять карт с подтверждёнными сериями, пять побед и четыре поражения. Очное сравнение с Yakult Brothers вернуло ровно карты `8794511950` и `8794593044`. Обе выиграл Yakult. Cloud Dawning играл за Radiant на первой карте и за Dire на второй. Обратный порядок команд и срез на момент начала второй карты проверены. В срез вошла только первая карта.

Функциональный результат API совпал с отчётом ПК2. Полные логические SHA исходных копий ПК1 и ПК2 различаются, а SHA области ACL и исходного предпросмотра совпали. Внутри копии ПК1 логическое состояние до и после проверки API совпало. Анонимные запросы и сравнение без CSRF отклонены, временный сеанс удалён. Прошли шесть целевых тестов и сборка API. Отчёт `.tools/acl-r5-api-evidence-pc1-api-20261206.json` имеет SHA-256 `fdb46b1a970e4583c5a7db4fcd8375ed14703c485a1a8f7f68817cbd9ee95914`. Следующая задача — перенести чтение подтверждённой стороны из коммита `8d26d88` в текущую ветку. Прямое применение патча конфликтует с изменениями `pro-map-repository.ts`.

**6 декабря · восстановление после прерывания ACL r5 на ПК1.** В первой одноразовой базе зафиксированы 10 из 37 карт, 100 слотов и 20 квитанций. Проверка исходного состояния отклонила частично изменившуюся базу. Дамп восстановлен во второй одноразовой базе за 58 секунд. Совпали логические отпечатки 150 таблиц схемы `public` и значения 34 последовательностей. Предпросмотр вернулся к исходному SHA `b6b83f364ea54082b8414fea9ee82c6ab0bea230b6566bce7e0d2fb222826a0a`, 37 отсутствующим картам и нулю предложенных ревизий. Исходный снимок повторно прошёл сверку по SHA, обе копии удалены.

Отчёт запуска `pc1-interruption-20261206` находится в `.tools/acl-r5-recovery-pc1-interruption-20261206.json`, SHA-256 `3531aff0b63c936612cc7c87b4f0b19523b1f8c080a79799c702aea3b4ab7e74`. Поле `assignee` наследуется из сценария ПК2. Прошли семь целевых тестов резервного копирования и защиты сценария. Следующая задача — повторить на ПК1 проверку карточки Cloud Dawning и сравнения с Yakult Brothers через штатный API на изолированной копии.

**6 декабря · полная репетиция ACL r5 на ПК1.** Сценарий из коммита ПК2 `8b7dded7` создал одноразовую копию проверенного снимка, импортировал 37 карт и записал 44 свидетельства связи с сериями. Подтверждены 46 связанных карт, 460 игровых слотов и все 46 статусов серии. Повтор дал ноль новых строк и ревизий. Проверки отката записи серии OpenDota и встречи PandaScore прошли. Снимки 18 таблиц с архивными данными совпали. Одноразовая база удалена. Прошли 13 целевых тестов сценария и предпросмотра.

Отчёт ПК1 `.tools/acl-r5-rehearsal-pc1-full-20261206.json` имеет SHA-256 `e7bf91c8d567aaaef34da146ff6fd35a7403e93f0852f10732070d5237e2c115`. Итоги первого и повторного импорта и проверки откатов совпали с отчётом ПК2. SHA планов в одноразовых базах различаются из-за привязки плана к локальному состоянию. Следующий шаг — проверить на ПК1 восстановление из дампа после намеренного прерывания импорта.

**6 декабря · переход ACL r5 в готовность на ПК1.** Проверены все 79 файлов r4. Исходный SHA состояния совпал с манифестом при UTC в сеансе PostgreSQL. Хеш r4 включает текстовое представление времени миграций, поэтому сеанс с часовым поясом Europe/Moscow давал другой SHA. Для повтора с закреплённым кодом `ca8876ac` укажите UTC в параметре подключения к изолированному серверу.

Штатная репетиция r4 в автоматически созданной копии импортировала 37 карт, добавила доказательства для 17 аккаунтов и зарегистрировала 19 серий OpenDota и одну встречу PandaScore. После прогона связаны все 46 карт и разрешены 460 игровых слотов. Повторный импорт всех 37 карт распознан как дубликат. Сохранность девяти старых карт проверена, исходный снимок повторно дал прежний SHA.

Перед проверкой намеренного повреждения старой карты на одноразовой копии дважды выполнена функция предпросмотра из неизменённого пакета r5. Оба прогона дали `ready`, 44 предложенные ревизии для 25 серий и один SHA плана `355ab52a55729b3ac666cb63233ea5a987749b56fe9ce3116aa546cc0aec3715`. Статус и объём совпали с отчётом ПК2. SHA подготовленного плана ПК2 отличается, поскольку планы привязаны к состоянию конкретных копий и включают их локальные UUID. Предпросмотр выполнил ноль записей. Одноразовая база удалена. Следующий шаг — принять проверенный код записи доказательств r5 и повторить его на изолированной копии.

**6 декабря · ACL r5 на ПК1.** В отдельной PostgreSQL восстановлен обезличенный снимок ПК2 из передачи r2. Совпали счётчики всех 150 публичных таблиц и 101 миграции. Результат штатного предпросмотра совпал с отчётом ПК2 по всем полям плана, включая 44 строки и SHA-256 `b6b83f364ea54082b8414fea9ee82c6ab0bea230b6566bce7e0d2fb222826a0a`. При повторном запуске менялось только время снимка. Статус `needs_base_import` означает, что в базовом снимке отсутствуют 37 карт. План предложил ноль ревизий. Для проверки перехода в `ready` требуется репетиция базового импорта r4 на отдельной копии и повторный предпросмотр r5. [Состав передачи](https://github.com/Ritle/dotaanalitic/blob/e1f4e87d/docs/PC2_ALL_HANDOFF_2026_12_06.md)

**6 декабря · повтор на свежих ответах OpenDota.** В отдельной PostgreSQL приняты карты `8794511950` и `8794593044`. Проверены 20 записей «слот, Steam32, герой» и все 48 событий драфта. Повтор обеих загрузок распознан как дубликат. Входы совпали с проекцией ПК2 по лиге, времени, длительности, результату, командам, серии и десяти аккаунтам на каждой карте. Для второй карты OpenDota снова вернул `series_id=0` и пропустил ID Dire. По сверенной встрече PandaScore `1467989` предпросмотр вернул оба расхождения, применение отклонено, итоговые счётчики серий, связей карт и квитанций применения равны нулю.

SHA-256 свежих ответов по картам: `1a8d1140268c20d3a23dbabd7d0c5876b5f227351b46f437dd3bcf392e5bedc5` и `1fe3a53390320140be08a1389c999a41768e967afcbb060672f32499955aea5a` соответственно. Справочник `/heroes` совпал по SHA-256 с использованным ПК2. Свежие ответы по картам и `/leagues` имеют другие хеши. Точный повтор по архиву ПК2 остаётся открытым. [Статус передачи оригиналов](https://github.com/Ritle/dotaanalitic/commit/5cff3860)

**6 декабря · приёмка ПК1.** В отдельной PostgreSQL штатный CLI с запросом из отчёта ПК2 вернул `blocked` для встречи PandaScore `1467989` и серии OpenDota `1093258`. Причины — `REVIEWED_MAP_MEMBERSHIP_MISMATCH` и `REVIEWED_SERIES_FORMAT_MISMATCH`. Применение отклонено как `series_plan_not_ready`, а использование отпечатка старого запроса отклонено как `series_plan_changed`. В базе осталось ноль записей серии, квитанций применения и карт со связью на серию. Для проверки входы собраны из принятой проекции отчёта ПК2. Поле героев заполнено тестовыми значениями. Полный повтор импорта ждёт исходных ответов OpenDota. [Запрос недостающих файлов](https://github.com/Ritle/dotaanalitic/commit/6b481cee804e8ed39cbe36683b2d28de7549c5d3)

На 2026-11-01 **все36 локальных pro-карт связаны с28 сериями OpenDota**. Policy `reviewed-opendota-series-v2` добавляет подтверждённый формат BO2 для `series_type=3`; последние серии903379/903582 зарегистрированы. Ниже сохранены предыдущие checkpoint16/8 и34/26 как история. Общий corpus gate, S1-07 и S3-01 остаются открытыми. Это группировка карт для последующей проверки выборок, а не прогноз серии или доказательство состава до старта.

## Контракт и запуск

После `pnpm db:migrate` (001–022) создайте конфиг с уникальными decimal-string `providerSeriesIds` (1–50) и прошедшим UTC `snapshotAt` с миллисекундами:

```json
{"providerSeriesIds":["1157928"],"snapshotAt":"2026-11-01T18:29:53.047Z"}
```

```powershell
pnpm series:provision preview .tools/series-request.json .tools/series-plan.json
pnpm series:provision apply .tools/series-request.json <fingerprint-из-плана> .tools/series-applied.json
pnpm test:series-provision
```

Каждый output должен быть новым файлом. Fingerprint — SHA канонического содержимого плана, не SHA файла JSON. Preview выполняет SELECT в repeatable-read, включая row SHARE locks существующего OutcomeVerifier. Он ничего не записывает, но не объявляет транзакцию SQL READ ONLY из-за этих блокировок.

### Сверенная встреча PandaScore

Если при сверке установлены встреча PandaScore и полный список сыгранных карт, передайте `reviewedMeetings` в запросах preview и apply. Для каждой встречи укажите формат `bestOf`, игровые ID `playedMapIds`, время наблюдения `observedAt` в UTC и SHA-256 отчёта, который подтверждает связь встречи с картами. Список задаёт состав встречи. Номера карт по порядку элементов не назначаются.

Для встречи Yakult Brothers — Cloud Dawning передаются обе сыгранные карты:

```json
{
  "providerSeriesIds": ["1093258"],
  "snapshotAt": "2026-12-05T22:10:00.000Z",
  "reviewedMeetings": [
    {
      "providerSeriesId": "1093258",
      "pandaScoreMatchId": "1467989",
      "bestOf": 3,
      "playedMapIds": ["8794511950", "8794593044"],
      "observedAt": "2026-12-05T21:52:23.114Z",
      "evidenceSha256": "2c0d2d4b3ee957a2f71bde3a12d3f57fd9f7da541eb5c46bbdfbb5198660103a"
    }
  ]
}
```

Формат и список сравниваются с планом OpenDota. Различие даёт `REVIEWED_SERIES_FORMAT_MISMATCH` или `REVIEWED_MAP_MEMBERSHIP_MISMATCH`. Наблюдение после среза даёт `REVIEWED_MEETING_AFTER_SNAPSHOT`. Любая из этих причин блокирует применение всего плана. Изменение доказательства, включая SHA отчёта, требует нового preview. Программа сохраняет переданный SHA в плане. Содержимое исходного отчёта проверяется при подготовке конфига.

Запросы с `reviewedMeetings` получают политику v4. Запросы без поля по-прежнему проверяют только локальные сведения OpenDota по v3. Для ACL China используйте сверенный запрос. Регистрация связи и номера второй карты потребует отдельного подтверждения.

Проверяются все **локально известные** карты каждого source series ID и все их receipts, включая received/quarantined: положительный pro/outcome gate, numeric team/league references, обе стороны без зависимости от Radiant/Dire, согласованность источников и существующих canonical series. Противоречия, неподтверждённые исходы, неоднозначные aliases, поздние receipts, отсутствие canonical references блокируют весь план. Receipt clock сохраняется с микросекундами: даже +1µs после snapshot исключается. Лимиты 500 карт/5000 receipts завершаются явной ошибкой, без усечения.

Текущая policy v3 поддерживает source enum `series_type=0 → best_of=1`, `1 → 3`, `2 → 5`, `3 → 2`; 4, null, отсутствующий ключ и неизвестные значения блокируются. Значения BO3/BO5 сверены с [документацией Dota2.SeriesType](https://github.com/Arcana/node-dota2#dota2seriestype--enum); основание для BO2 приведено ниже, для BO1 — в [E1 review](S3_01_E1_LINKS.md). `series_type` и `ELeagueNodeType` — разные перечисления. Больше best_of известных карт — конфликт; меньше best_of не доказывает неполноту или завершение серии. BO2 допускает ничью1:1, поэтому победитель серии не выводится. Исторические результаты v1/v2 ниже сохраняются; pending планы v2 требуют нового preview, уже применённые batches воспроизводятся по прежнему fingerprint.

## Подтверждение BO2 и применение policy v2

[Официальный GetLeagueData Valve для лиги16935](https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=16935&delay_seconds=0) возвращает для903379/903582 `series_infos.series_type=3` и соответствующие узлы `node_type=4`. Сопоставлены numeric series/map/team IDs с сохранёнными OpenDota observations; порядок команд сравнивается независимо от стороны. Всего в ответе24 однозначных соответствия3→4 и одна запись type3 без однозначного узла. Источник не объявляется полностью покрытым.

Определение `ELeagueNodeType.BEST_OF_TWO=4` взято из [дампа протокола игры, revision5315698](https://github.com/SteamTracking/Protobufs/blob/531569870d2d1ff08e163e6845bd6ef0e45dfabc/dota2/dota_gcmessages_common_league.proto). SteamTracking — стороннее зеркало, не репозиторий Valve. Revision датирован2023-08-30; это не доказательство исторического knownAt для конкретной карты. Оба использованных body получены с HTTP200 и сохранены с SHA-256. [Source manifest](evidence/s1-08-bo2-source.json) различает время сохранения файла и время события; scores0:2/1:1 имеют явный порядок source team IDs.

Новая policy меняет fingerprint новых планов; уже применённые v1 batches остаются неизменными и воспроизводятся по прежнему fingerprint. Pending v1 preview требует нового preview. Рабочий apply создал2 серии/1 batch; повтор вернул `already_applied` без новых записей. Отдельно проверен replay прежней v1 партии18 серий. Статус, scheduled_at и batch known_at новых серий NULL. Официальные sibling IDs/счёт/порядок карт в БД не переносились: на каждую новую серию по-прежнему импортирована одна карта.

Штатный reimport20 сохранённых observations:2 изменения/18 duplicate; повтор20 duplicate. Старые26 series, все match_players, исходы, герои и прежние receipts сохранены. Итог:36 карт/28 серий/3 batches/114 assessments/155 receipts, players/proofs165, identity revision330. Outcome/players/heroes/teams/series36/36, conflicts0; timeline/canonical patch unknown36. Strict pre/post36 candidates/0 eligible, datasets0/active models0; причины неизвестной серии исчезли. Позднее подтверждение identity не делает состав доступным до начала карты.

Регрессионные тесты сначала воспроизвели3 ошибки старой policy, затем прошли вместе с существующими проверками: ничья BO2 при смене сторон, третья карта и противоречивые BO2/BO3 observations. PASS: frozen install/typecheck/448 unit/build,34 PG (13 series provision +14 importer +7 dataset-series),22 migration checksum checks. SQL001–022, зависимости, UI и prediction gates не менялись; browser/Python/backtest не запускались. Новых OpenDota map HTTP0; live Valve/protobuf research не является новым audit импортированных карт.

[Manifest применения, проверки и SHA](evidence/s1-08-bo2-series.json), [качество](evidence/s1-08-bo2-quality.json). Полные body/планы/helper остаются локально в ignored `.tools`; один checkout не воспроизводит exact-byte replay без этих файлов.

Apply в короткой транзакции блокирует изменение matches/teams/leagues/receipts/series (lock timeout 5s), повторяет проверку и сравнивает fingerprint. Изменившийся план требует нового preview; частичной регистрации нет. Новая миграция 022 разрешает NULL status серии, сохраняя legacy default, и добавляет immutable `series_provision_batches`. Новые серии явно имеют status/scheduled_at NULL; map number, счёт перед картой и first pick не выводятся. `known_at` batch всегда NULL, `recorded_at` — серверное время регистрации. SQL001–021 не изменялись.

Повторный apply того же fingerprint возвращает `already_applied` и исторический результат batch, без новых записей. Поле `created` в этом ответе описывает первоначальное применение, а не число повторных вставок. Такой replay не является новой проверкой текущего состояния: для неё нужен новый preview.

Provisioner не меняет maps (`mapWrites:0`). Затем штатный importer заново обрабатывает проверенные captures и связывает карты с registry. Известное несовпадение league теперь не позволяет importer присоединить серию; legacy NULL league остаётся совместимым, новые reviewed series всегда имеют проверенную league. Старые receipts/quality snapshots сохраняются.

## Реальное применение

Использованы прежние captures S1-13/S1-21 и их SHA-bound live audits. Новых provider HTTP запросов **0**; это replay ранее полученных реальных данных, не новая live coverage audit и не синтетика. Планы reimport содержат по 10 карт с пересечением 4; итоговый N остаётся 16.

| Source series ID | Локальные карты |
|---|---:|
| 1156918 | 1 |
| 1157928 | 2 |
| 1159662 | 2 |
| 1161402 | 3 |
| 1161529 | 1 |
| 1161942 | 3 |
| 1162416 | 2 |
| 1162593 | 2 |

Все 8 групп прошли preview; применена 022, создано 8 registry rows/1 batch. Replay миграций: 22 SKIP. Reimport: 20 обработок, 0 ошибок; повтор обоих captures: 10+10 duplicate, без новых revisions. Качество series: **0 → 16 eligible**, canonical conflicts 0. Outcome/heroes/teams eligible16, players eligible4/unknown12, timeline unknown16, canonical patch unknown16. Quality replay совпал по fingerprint. Полнота удалённого состава серии остаётся unknown; группы из 1–3 карт не объявляются полными сериями.

В БД: maps16, assessments41 (было21), receipts62 (было42), datasets0, active models0, source observations2; field observations с known_at по-прежнему0. Строгие pre-match/post-draft preview: candidates16/eligible0. Пропала причина неизвестной серии, но остались недоступные as-of lineup/team/patch, а post-draft дополнительно требует hero context. Текущая полнота player references на 4 картах не равна историческому доказательству доступности состава.

Артефакты: [новый отчёт качества](evidence/s1-08-series-quality.json), [manifest с source/code SHA, registry IDs, replay и strict preview](evidence/s1-08-series-provision.json). Предыдущие evidence не перезаписаны; полные captures/планы остаются ignored в `.tools`.

## Проверки и следующий шаг

### Историческая партия после расширения корпуса

Проверены20 новых provider series IDs из SHA-bound capture [исторического расширения](evidence/s1-08-expansion-manifest.json). Новых provider HTTP запросов0. Общий preview корректно заблокирован из-за `SERIES_TYPE_UNSUPPORTED` у903379 (карта7927665228) и903582 (7928915377): source enum3 не преобразован в best_of по предположению. Остальные18 групп прошли отдельный preview без изменения policy; атомарно созданы18 canonical series и1 batch. Старые8 registry rows, все карты и receipts на этом шаге не изменились. Статус и scheduled_at новых серий NULL; known_at batch NULL.

Штатный importer повторно обработал20 сохранённых observations:18 изменённых связей/2 duplicate, затем20 duplicate при exact replay. Для18 карт data_revision выросла ровно на1. Полные map facts (кроме series/revision/ingest state/service timestamps), все player rows, старые receipts и18 нетронутых карт совпали с before snapshot; итоговый quality fingerprint стабилен при replay. База:36 карт/26 серий/2 batches/93 assessments/134 receipts; players59/proofs59/identity revision118 неизменны. Series eligible16→34, unknown2; outcome/heroes/teams36, players17. Scope новых групп — одна локальная карта на серию: полнота состава серии, номер карты и предшествующий счёт не установлены.

Strict pre/post previews по-прежнему36 candidates/0 eligible; datasets0/active models0/known field observations0.106 unresolved source accounts — следующий отдельный шаг. [Manifest с preview/replay/SHA и результатами проверок](evidence/s1-08-historical-series.json), [качество](evidence/s1-08-historical-series-quality.json). Полные планы/capture/helper находятся локально в ignored `.tools`, без них exact-byte replay нельзя воспроизвести из одного checkout. Source capture/audits предыдущего шага не перезаписаны.

Для этой партии пройдены frozen install/typecheck/unit/build,29 PG (10 series provision +14 importer +5 corpus quality),22 migration checksum checks. Production code, SQL, dependencies и UI не изменялись; browser/Python/backtest не запускались. Ни новые tests, ни weakened gates для этого применения существующих инструментов не добавлялись.

### Первый checkpoint

PASS: frozen install, typecheck, 434 unit, build; 10 новых PG случаев + 14 importer + 4 worker queue = 28 PG. Покрыты concurrent apply/replay, swapped sides, conflicting league/receipt, unsupported enum, новый sibling после preview, неоднозначные aliases, league mismatch importer и микросекундная граница. UI/Python/backtest не изменялись и не запускались. Windows spawn/store ограничения обходились разрешённым запуском вне sandbox, не заменой тестов.

Identity slice106 IDs и BO2 slice завершены: current players/series36/36. Следующий точный шаг **S1-08** — инвентаризация canonical patch/as-of evidence36 карт и6 provider patch codes через существующие границы S1-07: сопоставить сохранённые proofs, явно отделить подтверждённые интервалы от неизвестных. Не подставлять release timestamp по метке патча. Полнота IDs не создаёт исторический pre-start lineup; strict cohort/model gates сохраняются. Для следующей задачи — **GPT-6 Astra · High**, модель владелец выбирает вручную.
