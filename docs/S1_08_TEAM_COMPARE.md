# S1-08 — сравнение организаций, выбранных пятёрок и H2H

Реализован описательный owner-only `/compare?teamA=&teamB=` и stateless `POST /api/v1/teams/compare`. Владелец явно выбрал S1-08 после архивного checkpoint: [решение](S1_07_NEXT_STEP_DECISION.md). S1-07 остаётся открытым P0 gate перед прогнозами; ready comparison не означает model eligibility. Модель и teamAWinProbability всегда null, predictionEligibility=not_assessed.

## Запрос и UX

JSON содержит teamAId/teamBId (разные BIGINT-safe decimal strings), manual lineupA/lineupB по5 role slots1–5 с nullable playerId/isStandin, optional fromAt/cutoffAt/patchId/leagueId. Известные player IDs должны существовать в каталоге и быть различны между обеими пятёрками. Пустые ID остаются unknown, текущие-members flags не используются. Stand-in не даёт фиксированного штрафа. Это локальное редактирование, не подтверждённое участие и не сохранённый сценарий; persistence/revisions остаются S2-01.

Default:90 дней до серверного snapshotAt. Future cutoff/from>=cutoff отвергаются. Время UTC, API precision3. Выбор/редактирование input скрывает старый отчёт до нового submit; Vue Query key содержит весь applied input. Из home и organization page доступны ссылки. Bookmark сохраняет только ID организаций, не пятёрки. Loading/error/retry/empty/unknown states, mobile360px, internal table scrolling.

POST выбран для двух manual lineups в body; GET compare, ранее описанный как planned пример, не реализован параллельным вторым контрактом. Все endpoints остаются под session guard; POST также требует same-origin/CSRF, response no-store. Контроллер валидирует Zod, отвечает400 на некорректные IDs/пересечения/время и404 на неизвестную организацию. Никакого network provider request при сравнении.

## Подтверждённая история организации OpenDota

Если выбрана запись из каталога PandaScore, сервер ищет действующее подтверждение владельца для этого внешнего ID. Учитываются записи каталога и подтверждения с временем не позже среза отчёта. Сервер читает только локальную базу. Совпадение имени служит подсказкой при подготовке турнира и не используется как подтверждение в сравнении.

При наличии связи отчёт использует локальный ID организации OpenDota для статистики организации, её точной пятёрки, хронологической силы и очных встреч. Поля `input.teamAId`, `input.teamBId` и `organizationId` сохраняют выбранные записи. Поле `historyOrganization` возвращает ID источника, имя, решение владельца и время подтверждения. Интерфейс показывает источник рядом с цифрами организации. Если обе записи указывают на одну организацию, API возвращает 400. После отзыва подтверждения отчёт снова использует выбранную запись.

История текущей пятёрки по всем организациям по-прежнему определяется по пяти аккаунтам. Историю организации можно увидеть и при нуле совместных карт у этой пятёрки. Отчёт является описательным.

## Выборки

- Организация: все eligible карты выбранного периода/patch/league; отдельно последние20, native Radiant/Dire и opponent ID breakdown. История организации не называется текущей пятёркой. WR — raw observed wins/N, N0→null, без decay/smoothing/50-50.
- Точная выбранная пятёрка в этой организации: только5 подтверждённых source-account identities на native slots, совпавшие с выбранным fingerprint. Старые победы другой пятёрки не наследуются. Неизвестный/непроверенный input→N=null; известная пятёрка без наблюдений→N0/WRnull.
- Пятёрка/co-play через любые организации: existing roster builder, exact-five/10 unordered pairs/personal/confirmed-role counts/churn. from/cutoff/patch/league применяются к загруженному корпусу;90-day freshness — пересечение с выбранным периодом. Role slots пользователя не объявляются историческими ролями.
- Патч на дату cutoff: resolvePatchAt по reviewed registry на текущий snapshot (retrospective display), без provider-code/catalog fallback. Нет verified patch→currentPatch=null и warning, raw period работает. При explicit patch filter current-patch row — его пересечение с этим фильтром.
- H2H организаций — фактические карты между ID истории обеих сторон. Один результат соответствует одной карте. В выборку входят карты со `startedAt < cutoff` и `completedAt <= cutoff`. Итог охватывает всё окно, UI показывает последние 100 строк и число скрытых карт.
- H2H двух выбранных пятёрок: тот же tag-scoped cohort плюс два точных fingerprint. Неполная historical пятёрка даёт matchesSelectedFives=null и coverage warning, не guessed match. Unknown manual input→итог N=null. Actual participants в строке следуют native slots0–4/128–132; A/B не фиксированы за Radiant/Dire, outcome переводится относительно A.

Pro=true/non-conflict/completion и identity/patch/role/series boundaries переиспользуются. Cached player_id не является identity authority. Nick/current-team flag не склеивают людей. Cross-org player history не становится H2H этих организаций. Pro/unfinished/conflict/global missingness counters ортогональны, не обязаны складываться в denominator одного отчёта.

## Сила соперников

`readStrengthHistory` выделен из S1-05 без изменения алгоритма/старого endpoint. Shared global history читается один раз в той же repeatable-read транзакции, затем chronological player-mean Elo вычисляется для A/B. Frozen start ratings, evidence-known updates, microsecond clocks, series-independent single-map semantics и late-conflict stop сохранены.

**Elo имеет отдельный cohort:** последние20 organization maps в выбранном периоде, без patch/league фильтра, с полным earlier global warmup. Input/snapshot/proof manifest/coverage возвращаются внутри strength DTO. UI явно показывает это различие, rated N и число соперников с предыдущей историей. Это unvalidated experimental Elo, не внешний официальный ordinal rank, не текущий рейтинг вручную заданной пятёрки и не вероятность. Если evidence недостаточно, оценка null; if global history>5000 — strength unavailable, raw compare остаётся доступным. Нельзя незаметно сокращать warmup до целевых двух тегов.

## Consistency, bounds и provenance

Один repeatable-read snapshot для names/catalog validation, descriptive inventory, selected-account evidence, registry/identity revisions и global strength warmup. Общий input/from/cutoff/snapshot/source/model и nested proof IDs/data revisions сохраняются в response. Current descriptive evidence не выдаётся за historical-known-asof feature cohort; source fetched after cutoff остаётся явным provenance.

Descriptive inventory ограничен5000 **глобальных candidates выбранного периода**, чтобы cross-org histories сравнивались на общем корпусе. Overflow→whole report unavailable, не truncated result. Это ограничение bounded local MVP, не полный production query optimizer. Strength отдельно ограничен5000 global pre-cutoff candidates за всю историю; overflow не скрывает raw display. Persistent cache/analysis snapshot storage/scenario tables не добавлены; Vue Query cache ephemeral/staleTime0.

## Закрытые квалификации в сравнении команд

Строка «Закрытые квалификации» доступна в таблице сравнения команд и в сравнении пятёрок на странице предстоящего матча. Она показывает количество карт, победы, поражения и сколько выбранных игроков совпало на скольких картах. Разверните «Карты и источники», чтобы увидеть результат каждой карты, дату получения и ссылки. Профессиональная статистика, Elo, обучение и проверочные выборки используют существующий отбор по `is_pro IS TRUE`.

API возвращает для каждой команды `closedQualifierMaps`. Пустой массив означает отсутствие подходящих карт в локальном проверенном каталоге. При неизвестном ID организации ответ содержит `null`. Для команды PandaScore используется подтверждённая привязка. Фильтр лиги переводится из локального ID в игровой ID, фильтр патча использует реестр релизов. Локальная pro-карта или карта с конфликтом исключается по ID. Проверенный каталог поставляется с сервером. В нём сохранены факты трёх карт и SHA-256 исходного отчёта. Команда воспроизведения ниже сверяет эти записи с отчётом из приватного реестра.

1. Для каждого этапа фиксируем выпуск турнира, регион, тип «закрытая квалификация», ссылку на сетку или расписание и числовой ID лиги игровых карт. При общей лиге для нескольких этапов нужна привязка конкретной карты к закрытому этапу. Одного слова Qualifiers в названии недостаточно.
2. Для карты сверяем игровой ID, ID лиги, обе организации на их фактических сторонах, начало, длительность и победившую сторону по деталям карты из двух источников. В отчёте сохраняем источники, время получения и ревизию. При пропуске или расхождении обязательных полей карта ожидает уточнения.
3. Применяем выбранный период, фильтры лиги и патча. Начало должно попасть в период, результат относится к карте, завершившейся строго раньше среза. Время получения показываем отдельно. Поздняя сверка допустима для ретроспективного просмотра. Повторный ответ с тем же игровым ID учитывается один раз. В дополнительную строку включаем только карты вне основной профессиональной выборки.
4. Победу считаем относительно стороны организации. Совпадение с текущим составом показываем по подтверждённым числовым аккаунтам одной стороны. Если установить все пять исторических или выбранных аккаунтов не удалось, пересечение и точная пятёрка получают статус «неизвестно». При полном составе точное совпадение требует пяти из пяти. Имена и роли для этого сравнения не нужны.
5. Показываем период, число карт, победы и поражения, покрытие по составу и источник. При нуле карт процент побед пуст. Расхождение в группировке по сериям допускает показ проверенных результатов отдельных карт. Для подсчёта серий требуется отдельная проверка их границ.

| Проверенный случай | Решение |
| --- | --- |
| BLAST Slam IX, Китай, закрытый отбор, OpenDota `20389`, турнир PandaScore `22217` | Для Tidebound за исследованные 90 дней подходят три проверенных ID. У организации 1 победа и 2 поражения. Во всех трёх картах совпало 4/5, у точной текущей пятёрки 0 карт. Основание распространяется только на эти три карты. |
| DreamLeague 30, запись каталога `20359` с названием Qualifiers | Запись каталога подтверждает наличие квалификации. Для допуска нужны подтверждение конкретной закрытой стадии и сверка по игровым ID. |
| Повтор карты, неизвестная сторона, незавершённая карта, открытый отбор | Повтор не увеличивает счётчик. Неизвестная сторона и незавершённая карта исключают подсчёт исхода. Открытый отбор вне области этой строки. |

Команда для воспроизведения результата после скачивания отчёта из приватного реестра (путь последнего аргумента можно заменить). Проверка сверяет SHA-256 исходного отчёта, вычисляет исходы с учётом сторон и пересечение аккаунтов каждой карты.

```powershell
node tools/research/replay-tidebound-qualifier.mjs .tools/pc1-tidebound-sources/pc1-tidebound-cross-source-history-20261202.json
```

[Сверка трёх карт и SHA-256](PC1_DL30_ROSTER_INTEGRATION.md#сверка-свежих-карт-team-tidebound-между-источниками) · [Источник ID DreamLeague](S3_04_CONDITIONAL_COLLECTION_LIVE_PREFLIGHT.md)

## Проверки

`pnpm test:compare`: реальный PostgreSQL + Fastify/owner/CSRF, synthetic isolated data. Unit compare tests входят в pnpm test. Regression existing strength API обязателен после extraction reader. Chromium compare spec проверяет реальный auth/API/tempDB, замену/unknown/empty/error и360px; fixtures не попадают в working DB. Конкретные результаты — [PROGRESS](PROGRESS.md).
