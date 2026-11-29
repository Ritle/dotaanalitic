# Готовность заявок DreamLeague 30

## Когда появится прогноз BO3

30 ноября 2026 года в 01:30 МСК PandaScore вернул для сезона 30 (`11243`) один этап — Group Stage (`22545`). В полном ответе по матчам было 0 встреч, в ответе по заявкам — 0 команд. На этот момент в приложении нельзя было выбрать конкретный BO3 DreamLeague 30. В отдельном локальном срезе у всех 120 ожидаемых игроков есть минимум пять подтверждённых профессиональных карт. При публикации пары ещё требуется сверить участников с этой встречей. [Покрытие истории](#дозагрузка-истории-шести-игроков)

Когда у предстоящей встречи появятся обе команды, откройте «Предстоящие матчи», нажмите «Выбрать» у пары и найдите «Победитель встречи · BO3». Статус модели виден до ручного подтверждения ролей. Для свежей подходящей встречи владельцу доступна кнопка «Сохранить попытку BO3». Она добавляет в журнал строку «Прогноз не выдан». В текущей версии у попытки обе вероятности и версия модели равны `null`.

Независимая проверка прямого Elo завершилась. На 100 BO3 восьми турниров верно выбраны 52 победителя. Brier составил 0,2560 при пороге ≤ 0,2450, log loss — 0,7060 при пороге ≤ 0,6850. Офлайн-повтор воспроизвёл SHA-256 результата `f05f20a7de6282a30c95fc0ed8c3fc02346648b10a20fdb48a95f398e69da37d`. Для публикации нужен кандидат, прошедший свою независимую проверку, его отдельная активация и подключение расчёта серии. Сегодня контракт API поддерживает только статус `unavailable`. DreamLeague 30 служит для наблюдения за доступностью данных до начала матчей. [Результаты проверки модели](S3_09_BO3_HISTORICAL_V2_RESULT.md) · [План наблюдения](S3_09_BO3_LIVE_TIMING.md)

В общем реестре сохранён `s309-dl30-pandascore-stage-refresh-r2.json`, SHA-256 `7873e3dae76ea2e5b451055f8fc6107eddddc2ec0067800940216dca16c9d300`. В нём указаны адреса запросов, время получения и хэши ответов. Маршрут приложения проверяется отдельно на синтетической встрече в PostgreSQL и Chromium.

## Сводка 24 участников

На 30 ноября 2026 года в 00:54 МСК для **24 из 24 команд** собраны ожидаемые пятёрки. Все **120 из 120 Steam-аккаунтов** различны и подтверждены в локальном реестре идентичностей, ревизия `1269`. За минуту до этого PandaScore вернул один этап `22545` в редакции `11243` и по нему **0 матчей, 0 заявок**. Проверка состава для конкретной серии потребует пары команд и актуальной информации по встрече. [Участники, формат и даты ESL](https://pro.eslgaming.com/dreamleague/) · [Матчи этапа PandaScore](https://api.pandascore.co/tournaments/22545/matches) · [Заявки этапа PandaScore](https://api.pandascore.co/tournaments/22545/rosters)

Знак «—» означает, что отдельного расхождения в проверенных источниках для команды не выявлено.

| Команда | Carry | Mid | Offlane | Semi Support | Hard Support | Что сверить для серии |
| --- | --- | --- | --- | --- | --- | --- |
| Aurora Gaming | skiter | Mikoto | Ws | Mira | kaori | — |
| DO KONCA | Kiritych~ | kiyotaka | MieRo | Save- | Kataomi\` | — |
| Natus Vincere | gotthejuice | Niku | pma | daze | Riddys | — |
| PARIVISION | Satanic | No[o]ne- | Noticed | 9Class | Dukalis | — |
| LEGION | Darklord,,\` | Copy | Malik | KG_Zayac | Xakoda | — |
| Team Tidebound | shiro | NothingToSay | Yang | Pyw | y\` | Pyw объявлен вместо planet |
| Team Yandex | watson | CHIRA_JUNIOR | ATF | Saksa | Malady | — |
| LGD Gaming | Wits | SumaiL- | Davai | Thiolicor | Sneyking | — |
| Xtreme Gaming | Ame | Xm | Zeal | XinQ | BoBoKa | — |
| 1w Team | Pure | bzm | 33 | Ari | Whitemon | — |
| GamerLegion | Yuma | RCY | Fayde | Bignum | Speeed | Источники расходятся по позициям 4 и 5 |
| Team Liquid | miCKe | Malr1ne | Wisper | Boxi | tOfu | — |
| Team Nemesis | JaCkky | Ken | Jabz | Jhocam | NARMAN | — |
| Team Spirit | Yatoro | Larl | Batyuk | not me | rue | — |
| OG | Natsumi | Topson | SSS | OneJey | skem | — |
| Team Lynx | v1olent\` | mellojul | htiviy_vladik | QBFY | kreker | PandaScore относит v1olent к L1ga Team |
| Yellow Submarine | rincyq | Rain | mangekyou | prblms | aik | В списке турнира prblms, последние карты играл mrls |
| Team Resilience | Erika | Echozz | niu | TK | zzq | — |
| RISE | Ghost | MidOne | woMy | Tims | xNova | woMy объявлен вместо Raven |
| PlayTime | Parker | SLATEM$ | Frank | Asao | MoOz | Связать ID команды на основном этапе с пятёркой Skyreavers |
| IC x Insanity | yowaai | Ethereal | Norma | Fernans | Hyuga | — |
| CyberHero | WoE | Ainkrad | bb3px | sematary | Htrd | — |
| Froglings | V-Tune | Stojkov | SaberLight | xsvampire | KJ | — |
| HULIGANI | TA2000 | Mirage\` | elmo^^ | queezy | Rein | PandaScore относит Mirage к L1ga Team |

Для Team Lynx и HULIGANI роли взяты из списка турнира и сопоставлены с аккаунтами на профессиональных картах. Для RISE и Tidebound использованы объявления о заменах. Роли остальных команд и исключения задокументированы в проверках ниже. [Список на DreamLeague 30](https://esport.vision/tournament.html?lp=DreamLeague/30) · [Сверка Team Lynx и HULIGANI](#team-lynx-и-huligani) · [Три пятёрки и замены](#ожидаемые-пятёрки-aurora-ic-x-insanity-и-rise) · [Сверка 15 прежних пятёрок](#сверка-15-прежних-пятёрок-со-списком-турнира)

В общем реестре опубликован `s309-dl30-team-readiness-summary-r1.json`, SHA-256 `aea2251993e7cba44ea212d73250f29ec15af0d7fdb31ae9d2a7f2b76f8e1b81`. В нём для каждой роли указан Steam account ID, числовой ID игрока PandaScore, результат проверки локальной привязки, ссылка на исходный отчёт и время проверки. Состояние этапа записано с адресами, временем получения и SHA-256 ответов API. Сводка предназначена для подготовки составов и истории игроков к первому раунду.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get-report s309-dl30-team-readiness-summary-r1.json .tools/dl30-team-readiness-summary.json
```

## Покрытие профессиональной историей

По повторному срезу в 01:19 МСК все 120 игроков прошли порог. Ниже сохранены результаты до импорта. [Итоги дозагрузки](#дозагрузка-истории-шести-игроков)

На 30 ноября 2026 года в 01:05 МСК порог в **5 подходящих про-карт на игрока** прошли **114 из 120 игроков**. У **21 из 24 команд** прошла вся ожидаемая пятёрка. Использован текущий профиль признаков Elo для исследования предматчевой серии. Снимок проверяет только историю, доступную до указанного времени. [Профиль признаков](../packages/prediction/src/v1-features.ts)

Из 2 313 записей в локальном инвентаре 2 298 являются завершёнными про-картами с начала 2024 года до среза. Встроенная проверка доказательств и построитель признаков допустили 2 211 карт. Для каждой подходящей карты требуются подтверждённый исход, десять уникальных аккаунтов с проверенной идентичностью, привязка к серии и завершение строго раньше среза.

| Команда | Игрок | Завершённые локальные про-карты | Прошли проверку | Не хватает до пяти |
| --- | --- | ---: | ---: | ---: |
| Team Nemesis | Ken | 7 | 3 | 2 |
| Team Lynx | mellojul | 1 | 0 | 5 |
| Team Lynx | htiviy_vladik | 4 | 2 | 3 |
| Team Lynx | QBFY | 14 | 2 | 3 |
| Team Lynx | kreker | 14 | 2 | 3 |
| RISE | woMy | 5 | 4 | 1 |

У Ken четыре локальные карты отклонены из-за неподтверждённых аккаунтов на карте или связи с серией. У Team Lynx часть карт также не прошла сверку сторон и состава по первичному ответу. У woMy одна карта исключена из-за неподтверждённой личности на карте. Полный отчёт содержит причины по каждому из 120 аккаунтов. Один и тот же пропуск на карте может затронуть нескольких игроков.

В инвентаре отсутствуют три ранее проверенные карты Team Lynx с участием всех четырёх игроков из таблицы `9059343082`, `9059251035`, `9058294483`. Даже если все три пройдут локальную проверку, mellojul будет нужно ещё две. У Ken доступны четыре проверенные карты BLAST Slam IX, у woMy две карты отбора DreamLeague 30 за Direborn. Следующий шаг — проверить эти карты для локального импорта и добрать историю mellojul. [Карты Team Lynx](#team-lynx-и-huligani) · [История Ken](#аккаунты-tidebound-xtreme-nemesis-и-resilience) · [История woMy](#ожидаемые-пятёрки-aurora-ic-x-insanity-и-rise)

Отчёт `s309-dl30-local-history-coverage-r1.json` хранится в общем реестре. SHA-256 `08d8a803cc71b0d1bad4b22f27d0158d1a05c626b7d3e4c845d33fecd5beddec`. Для повтора на ПК1 используются зафиксированные составы и существующий приватный экспорт инвентаря. По мере импорта карт можно сформировать новый снимок штатным экспортом `series-development-export.mjs` и передать его SHA-256 в команду. Отчёты сохраняют время среза и контрольные суммы входов.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get-report s309-dl30-local-history-coverage-r1.json .tools/dl30-local-history-coverage.json
node tools/research/dl30-history-coverage.mjs .tools/dl30-all-roundtrip.json .tools/dl30-history-inventory-20261130.json bf56ba4945e2b7a90cf503452b173128b19d927152eafbfb3fd741acb1c6ae84 .tools/dl30-local-history-replay.json
```

## Дозагрузка истории шести игроков

На 30 ноября 2026 года в 01:19 МСК порог в пять пригодных про-карт прошли **120 из 120 игроков и все 24 ожидаемые пятёрки**. Для расчёта использована та же сводка аккаунтов и та же проверка истории Elo. Число подходящих карт в инвентаре выросло с 2 211 до 2 224.

| Команда | Игрок | Пригодных карт до импорта | После |
| --- | --- | ---: | ---: |
| Team Nemesis | Ken | 3 | 7 |
| Team Lynx | mellojul | 0 | 7 |
| Team Lynx | htiviy_vladik | 2 | 9 |
| Team Lynx | QBFY | 2 | 9 |
| Team Lynx | kreker | 2 | 9 |
| RISE | woMy | 4 | 6 |

Штатный импорт принял девять ранее известных карт и четыре дополнительные карты mellojul. На каждой из 13 карт подтверждены исход, про-статус, связь с серией и десять уникальных игроков. Зафиксированы две новые числовые привязки аккаунтов участников этих карт. Привязаны семь серий, а повторный импорт всех 13 карт вернул признак дубликата.

- Team Lynx, EPL Masters. Карты `9059343082`, `9059251035`, `9058294483`, `9058197429`, `9056536159`, `9056426458`, `9053787295`.
- Team Nemesis, BLAST Slam IX. Карты `9102662210`, `9102537211`, `9099614690`, `9099515151`.
- woMy за Direborn, квалификация DreamLeague 30. Карты `9047220381` и `9047166980`.

Покрытие относится к ожидаемым составам. Для предматчевого прогноза конкретной серии остаются привязка встречи, проверка её составов и независимый допуск серийной модели. [Требования к серийному прогнозу](S3_09_SERIES_DEVELOPMENT_EVALUATION.md)

В общем реестре доступны обновлённое покрытие `s309-dl30-local-history-coverage-r2.json` с SHA-256 `b12f2a6a8bce2cc9e24c6d629f40bdb834151abc35f58b51fc4fdf4aa1382ecb` и отчёт об импорте `s309-dl30-history-enrichment-r1.json` с SHA-256 `8fd217d7c61fcbbb1580f451b39c2c7d8f2f27540341e7ca8da52c29f2668b00`. Покрытие повторяется офлайн на новом снимке инвентаря.

```powershell
node tools/research/dl30-history-coverage.mjs .tools/dl30-all-roundtrip.json .tools/dl30-history-after-import-20261130.json aaa98096a558dfbb2e92f6ec6054d53a348459a54da148aafbe9874bf20888cb .tools/dl30-local-history-after-replay.json
```

## Проверка заявок 29 ноября

На 29 ноября 2026 года в 23:48 МСК ESL перечисляет 24 участника основного турнира. В швейцарском этапе 2–7 декабря играются BO3. В плей-офф 8–13 декабря финал имеет формат BO5. [Турнир и список команд ESL](https://pro.eslgaming.com/dreamleague/)

PandaScore опубликовал основную редакцию `11243` лиги `4125` и одну запись этапа `22545` с названием `Group Stage`. Отдельного этапа плей-офф в этой редакции на момент запроса нет. Запрос `/tournaments/22545/rosters` вернул HTTP 200 и пустой список. Из 77 сохранённых наблюдений расписания ни одно не содержит встречи редакции `11243`. Последнее наблюдение расписания получено 28 ноября в 00:32 МСК. В проверенной БД также отсутствует сохранённая заявка этапа. В каталогах Valve и OpenDota обнаружен ID квалификации `20359`, основной нативный ID пока не подтверждён.

## Что уже есть для подготовки

Для предварительной проверки названия 24 команд ESL сопоставлены с названиями в последних сохранённых заявках других этапов. Использованы регистр и пробелы после нормализации. Если за одним названием найдутся разные PandaScore ID, проверка потребует ручного уточнения. Для найденных заявок применены обычные правила проверки пятёрки и Steam-аккаунтов на момент аудита. Совпадение названий даёт кандидата на проверку. Для актуального состава нужна заявка DreamLeague 30.

| Готовность по другим этапам | Команд | Что найдено |
| --- | ---: | --- |
| Есть пять игроков с подтверждёнными Steam-аккаунтами | 15 | DO KONCA, Natus Vincere, PARIVISION, LEGION, Team Yandex, LGD Gaming, 1w Team, GamerLegion, Team Liquid, Team Spirit, OG, Yellow Submarine, PlayTime, CyberHero, Froglings |
| Пятёрка есть, требуется подтвердить аккаунты | 2 | Team Lynx и HULIGANI. По выбранным прежним заявкам отсутствуют подтверждения всех пяти аккаунтов каждой команды. |
| Требуется сопоставить команду и проверить пятёрку | 7 | Aurora Gaming, Team Tidebound, Xtreme Gaming, Team Nemesis, Team Resilience, RISE, IC x Insanity. Точного совпадения по названию в выборке сохранённых заявок нет. |

Для предварительной подготовки приоритет имеют семь команд без найденной заявки, Team Lynx и HULIGANI. При появлении заявки этапа нужно сверить игроков всех 24 команд, включая возможные замены у 15 команд с готовыми прежними пятёрками. Состав финалистов проверяется после определения пары в сетке.

## Проверка девяти команд по ID

Срез по 29 ноября 2026 года, 21:03 UTC. Проверены список участников ESL, каталог команд и игроков PandaScore, заявки квалификаций и числовые аккаунты OpenDota. Список команд основного этапа `/tournaments/22545/teams` также вернул пустой массив. Ниже указаны кандидаты для подготовки к турниру. [Участники и основания приглашения ESL](https://pro.eslgaming.com/dreamleague/) · [Команды этапа PandaScore](https://api.pandascore.co/tournaments/22545/teams)

| Название у ESL | Кандидат PandaScore | Игроков в профиле | Основание и ограничение |
| --- | --- | ---: | --- |
| Aurora Gaming | Aurora · 133882 | 7 | Вторая запись поиска — Aurora Esports club. Для выбора пяти нужна заявка. |
| Team Tidebound | Team Tidebound · 136140 | 5 | Точное имя в каталоге. |
| Xtreme Gaming | Xtreme Gaming · 128329 | 5 | Точное имя в каталоге. |
| Team Nemesis | Team Nemesis · 136650 | 5 | У академии отдельный ID 139402. |
| Team Resilience | Team Resilience · 138494 | 5 | Этот же ID выиграл китайский отбор 22193. |
| RISE | RISE · 139671 | 0 | ESL указывает слот SEA. В отборе 22180 победила Royal Bear · 139367. У RISE Esports ещё один ID 127471. |
| IC x Insanity | Inner Circle x Insanity · 137417 | 9 | Совпадает название после раскрытия «IC». Требуется выбор пяти. |

При подготовке RISE важно учитывать смену тега и замену игрока. Перенос всей прежней пятёрки Royal Bear дал бы неверный состав. [Заявка отбора PandaScore](https://api.pandascore.co/tournaments/22180/rosters) · [Сообщение о смене тега и замене](https://cyberscore.live/en/news/royal-bear-will-compete-under-the-rise-tag-at-dreamleague-season-30/)

### Team Lynx и HULIGANI

Для десяти игроков проверены числовые `account_id` и SteamID64 по реестру OpenDota. Пять аккаунтов каждой команды в точности совпали с пятью слотами её стороны на каждой из трёх последних карт, возвращённых для соответствующего ID команды. У всех шести карт турнирное лобби и уровень лиги `professional`. Для Team Lynx заявку с теми же пятью PandaScore ID также вернул западноевропейский отбор 22179. Это подтверждает участие пятёрок на прошлых картах. [Реестр OpenDota](https://api.opendota.com/api/proPlayers) · [Заявка отбора PandaScore](https://api.pandascore.co/tournaments/22179/rosters)

| Команда | Игрок в прежней заявке | ID игрока PandaScore | Steam account ID |
| --- | --- | ---: | ---: |
| Team Lynx | mellojul | 23116 | 40805086 |
| Team Lynx | V1olent | 38023 | 125445069 |
| Team Lynx | QBFY | 48121 | 276449590 |
| Team Lynx | VladikTheHtiviy | 53425 | 148612029 |
| Team Lynx | kreker | 56096 | 1048617659 |
| HULIGANI | TA2000 | 12572 | 96183976 |
| HULIGANI | Mirage` | 25505 | 140251702 |
| HULIGANI | Rein | 40599 | 122817493 |
| HULIGANI | queezy | 45013 | 206097366 |
| HULIGANI | elmo | 64906 | 331711578 |

Для двух несовпадающих ников есть отдельная числовая сверка. Dota2ProTracker показывает аккаунт 96183976 у TA2000, а справочник игровых ID Liquipedia связывает аккаунт 148612029 с VladikTheHtiviy. [Профиль TA2000](https://dota2protracker.com/player/TA2000) · [Справочник игровых ID](https://liquipedia.net/dota2/Module%3AIngameID/data)

Наиболее свежая из проверенных карт Team Lynx началась 24 октября, HULIGANI — 19 ноября. OpenDota указывает псевдонимы `htiviy_vladik` и `naive-` для двух аккаунтов; у TA2000 в PandaScore также сохранён slug `naive`. Между провайдерами сопоставлены кандидаты по заявке, псевдонимам и совместно сыгранным картам. Числовые пространства PandaScore и Steam различны. [Карта Team Lynx](https://www.opendota.com/matches/9059343082) · [Карта HULIGANI](https://www.opendota.com/matches/9096888698)

Поле текущей команды PandaScore у V1olent и Mirage` указывает на L1ga Team · 134134. В опубликованных списках на DreamLeague 30 V1olent указан у Team Lynx, Mirage` — у HULIGANI. Это даёт основание готовить историю обоих игроков. Для окончательного выбора пятёрки остаётся сверить турнирную заявку или объявление команды. [Список Team Lynx на турнир](https://stadiro.com/esports/dota2/teams/lynx/) · [Состав HULIGANI на DreamLeague 30](https://liquipedia.net/dota2/DreamLeague/30)

В общем реестре опубликован `s309-dl30-team-account-review-r1.json`, SHA-256 `73aaa9058326c246654351a05d95b480fb31b2c1c0353fa5cf079990ee62d4f9`. В нём сохранены десять пар ID, шесть карт с аккаунтами в порядке слотов, остальные совпадения поиска, адреса, время и хэши ответов. Следующий шаг — сверить аккаунты 20 игроков Team Tidebound, Xtreme Gaming, Team Nemesis и Team Resilience по про-картам. У этих четырёх команд в каталоге сейчас ровно по пять игроков.

Получить проверенную копию на любом ПК с доступом к реестру можно из корня проекта. Для назначения используйте свободное имя файла.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get 73aaa9058326c246654351a05d95b480fb31b2c1c0353fa5cf079990ee62d4f9 .tools/dl30-team-account-review.json
```

## Аккаунты Tidebound, Xtreme, Nemesis и Resilience

Для основного этапа Tidebound объявила Pyw вместо planet. Таблица ниже фиксирует исходную сверку каталожных аккаунтов. [Поправка к составу Tidebound](#замена-planet-у-team-tidebound)

На 30 ноября 2026 года в 00:18 МСК для всех 20 игроков найдено подтверждение Steam-аккаунта в локальном реестре идентичностей, ревизия `1269`. Профили игроков PandaScore указывают на те же команды, что и каталожные пятёрки. У каждого аккаунта найдена хотя бы одна карта с положительной классификацией как профессиональная. Роли в таблице взяты из профилей PandaScore. Запрос заявки основного этапа `22545` в 00:15 МСК вернул пустой список. [Участники ESL](https://pro.eslgaming.com/dreamleague/) · [Заявки этапа PandaScore](https://api.pandascore.co/tournaments/22545/rosters)

| Роль | Team Tidebound · 136140 | Xtreme Gaming · 128329 | Team Nemesis · 136650 | Team Resilience · 138494 |
| --- | --- | --- | --- | --- |
| Carry | shiro · `320252024` | Ame · `898754153` | JaCkky · `392565237` | Erika · `170896543` |
| Mid | NothingToSay · `173978074` | Xm · `137129583` | Ken · `218367241` | Echozz · `315272623` |
| Offlane | Yang · `139937922` | Zeal · `147767183` | Jabz · `100471531` | niu · `145957968` |
| Semi Support | planet · `150961567` | XinQ · `157475523` | Jhocam · `152859296` | TK · `391423488` |
| Hard Support | y` · `111114687` | BoBoKa · `207829314` | NARMAN · `343084576` | zzq · `249835593` |

Пятёрка Xtreme Gaming совпала с каталожной на четырёх картах BLAST Slam IX. У Team Nemesis также четыре совпадения. Карта `9102662210` проверена для обеих сторон и считается одной картой. Пятёрка Team Resilience совпала на четырёх картах китайского отбора DreamLeague 30. Те же пять PandaScore ID есть в заявке отбора `22193`. Имена `J`, `JACKBOYS` и `YSR-04E` в OpenDota соответствуют Jabz, JaCkky и Erika. [Карта Xtreme — Nemesis](https://www.opendota.com/matches/9102662210) · [Финал китайского отбора](https://www.opendota.com/matches/9045865531) · [Заявка отбора](https://api.pandascore.co/tournaments/22193/rosters) · [Профиль Jabz](https://dota2protracker.com/player/Jabz) · [Профиль JaCkky](https://liquipedia.net/dota2/JaCkky) · [Профиль Erika](https://liquipedia.net/dota2/Erika)

У Tidebound в четырёх последних картах, возвращённых через список команды OpenDota, играла пятёрка декабря 2025 года с Echozz и niu. Две карты китайского отбора BLAST от 17 октября 2026 года найдены по ID и подтверждают текущую каталожную пятёрку с NothingToSay и Yang. OpenDota классифицирует эти карты как `excluded`. Они подтверждают, кто играл, и исключены из подсчёта профессионального покрытия. У Yang и NothingToSay отдельно проверено по две про-карты в истории других команд. Для shiro выбран аккаунт из слотов Tidebound, поскольку в реестре OpenDota есть второй игрок с таким же ником без учёта регистра. [Список матчей Tidebound в OpenDota](https://api.opendota.com/api/teams/9640842/matches) · [Карты китайского отбора](https://dpcmeta.com/teams/5017210-team-resilience) · [Проверенная карта Tidebound](https://www.opendota.com/matches/9048812069) · [Про-карта Yang](https://www.opendota.com/matches/8855342929) · [Про-карта NothingToSay](https://www.opendota.com/matches/8946650558)

Приватный отчёт `s309-dl30-four-roster-review-r1.json` содержит 20 пар аккаунтов, проверенные слоты, основания классификации карт, ссылки и хэши ответов. SHA-256 `be0b295e6e774733b7e0979d25e853f70475f313ef8664ad6b7c466834c8db68`. Для итогового подтверждения состава на основном этапе нужна актуальная заявка турнира.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get-report s309-dl30-four-roster-review-r1.json .tools/dl30-four-roster-copy.json
```

## Ожидаемые пятёрки Aurora, IC x Insanity и RISE

На 30 ноября 2026 года в 00:27 МСК PandaScore вернул ноль заявок и ноль матчей для основного этапа `22545`. Для подготовки использованы опубликованные составы турнира, подтверждённые локальным реестром Steam-аккаунты и слоты недавних карт. В таблице указан ожидаемый состав по ролям из профилей PandaScore с учётом объявления о замене RISE. [Участники ESL](https://pro.eslgaming.com/dreamleague/) · [Турнирные списки](https://esport.vision/tournament.html?lp=DreamLeague/30) · [Расписание PandaScore](https://api.pandascore.co/tournaments/22545/matches)

| Роль | Aurora Gaming · 133882 | IC x Insanity · 137417 | RISE · 139671 |
| --- | --- | --- | --- |
| Carry | skiter · `100058342` | yowaai · `234119750` | Ghost · `206642367` |
| Mid | Mikoto · `301750126` | Ethereal · `1153798101` | MidOne · `116585378` |
| Offlane | Ws · `126842529` | Norma · `187123736` | woMy · `292829433` |
| Semi Support | Mira · `256156323` | Fernans · `1172719712` | Tims · `155494381` |
| Hard Support | kaori · `320219866` | Hyuga · `343909498` | xNova · `94296097` |

- **Aurora Gaming.** Все пять аккаунтов совпали на трёх проверенных картах BLAST Slam IX против PARIVISION. Каталог PandaScore также перечисляет Nightfall и kiyotaka. Опубликованная пятёрка на DreamLeague 30 совпадает с пятёркой, указанной организатором BLAST. [Пятёрка на DreamLeague 30](https://stadiro.com/esports/dota2/teams/aurora/) · [Заявка на серию BLAST](https://blast.tv/dota/tournaments/blast-slam-ix/series/94cc1031/parivision-aurora) · [Карта BLAST Slam IX](https://www.opendota.com/matches/9107983470)
- **IC x Insanity.** Тот же состав играл на всех пяти картах финала DreamLeague Division 2 Series 5 и на последней проверенной карте предыдущей серии. PandaScore оставляет в каталоге девять игроков, а ReadyCheck показывает другой набор из пяти. Для ожидаемой пятёрки использованы список турнира и фактические слоты финала. У Ethereal выбран аккаунт из этих слотов, поскольку OpenDota возвращает ещё одного игрока с таким же ником. [Пять карт финала](https://esport.vision/match.html?id=103214) · [Аккаунты на пятой карте](https://www.opendota.com/matches/9098485245) · [Расхождение в профиле команды](https://rdycheck.gg/dota-2/team/inner-circle)
- **RISE.** Четыре игрока и Raven совпали с заявкой Royal Bear на отборе и с составом на трёх проверенных картах финала. Для основного этапа вместо Raven объявлен woMy. PandaScore ID woMy — `25977`. В OpenDota он обозначен как `wota2`. Его аккаунт `292829433` подтверждён на двух картах за Direborn. У Royal Bear и RISE разные PandaScore ID `139367` и `139671` и разные нативные ID `10292188` и `10348482`. Список карт RISE пуст, поэтому история квалификации привязана к прежнему ID, а ожидаемая турнирная пятёрка включает замену. [Объявление замены](https://cyberscore.live/en/news/royal-bear-will-compete-under-the-rise-tag-at-dreamleague-season-30/) · [Заявка отбора](https://api.pandascore.co/tournaments/22180/rosters) · [Карта Royal Bear](https://www.opendota.com/matches/9049021991) · [Справочник игровых ID](https://liquipedia.net/dota2/Module%3AIngameID/data) · [Карта woMy](https://www.opendota.com/matches/9047220381)

### Замена planet у Team Tidebound

В предыдущей проверке подтверждена каталожная пятёрка Tidebound с planet на картах октября. Клуб 27 ноября объявил, что на DreamLeague 30 в четвёртой позиции сыграет **Pyw**. У него PandaScore ID `10227`, Steam account ID `138543123` и подтверждённая локальная привязка. Присутствие этого аккаунта проверено на двух про-картах китайского отбора The International 2026. Ожидаемая пятёрка Tidebound на DreamLeague 30 — shiro, NothingToSay, Yang, Pyw, y`. [Объявление клуба в пересказе](https://www.hleedu.com/news/web/other/2026-11-27/6b09808d9f896native.htm) · [Профиль Pyw](https://dota2protracker.com/player/138543123) · [Про-карта Pyw](https://www.opendota.com/matches/8855025901)

Отчёт `s309-dl30-expected-roster-review-r1.json` хранится в общем реестре. SHA-256 `edebea36f1a296bcf36e55b11823b344e0fa52c48f18beb9e6d873222a673928`. В нём 15 ожидаемых игроков трёх команд, поправка для Tidebound, карты, статусы локальных аккаунтов и хэши ответов API. Ожидаемые пятёрки пригодны для подготовки к турниру. Подтверждение участия в конкретной серии зависит от заявки или сведений о встрече.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get-report s309-dl30-expected-roster-review-r1.json .tools/dl30-expected-roster-copy.json
```

## Сверка 15 прежних пятёрок со списком турнира

Сверены 75 аккаунтов из прежних заявок с опубликованным списком игроков DreamLeague 30. У 13 команд совпали все пять игроков. Для PlayTime изменились все пять, для Yellow Submarine — один. Все 75 аккаунтов из ожидаемых пятёрок подтверждены в локальном реестре. На 30 ноября около 00:40 МСК этап PandaScore `22545` вернул ноль заявок и матчей. [Участники ESL](https://pro.eslgaming.com/dreamleague/) · [Опубликованные пятёрки](https://esport.vision/tournament.html?lp=DreamLeague/30) · [Расписание PandaScore](https://api.pandascore.co/tournaments/22545/matches)

| Результат | Команды | Действие для подготовки |
| --- | --- | --- |
| Совпало 5 из 5 у каждой из 13 команд | DO KONCA, Natus Vincere, PARIVISION, LEGION, Team Yandex, LGD Gaming, 1w Team, GamerLegion, Team Liquid, Team Spirit, OG, CyberHero, Froglings | Использовать проверенные аккаунты. В отчёте указаны варианты написания ников и расхождения по ролям. |
| Совпало 4 из 5 | Yellow Submarine | Подготовить историю prblms и сохранить mrls как вариант до подтверждения состава на серии. |
| Совпало 0 из 5 | PlayTime | Для ожидаемой пятёрки использовать игроков Skyreavers и сверить ID команды по расписанию турнира. |

### PlayTime

ESL перечисляет PlayTime как участника из южноамериканского отбора. Слот выиграла Skyreavers, которая сыграет под тегом PlayTime. Прежний список PandaScore `137885` взят с другого этапа. В отборе Skyreavers имела PandaScore ID `139394`. Родная запись OpenDota на финальных картах называется `The Bot^$` и имеет ID `10115902`. Серия `1155113` сопоставлена по сопернику Amaru Gaming, времени старта, счёту 3:1 и пяти аккаунтам на каждой из четырёх карт. [Объявление тега](https://cyberscore.live/en/news/skyreavers-will-compete-under-the-playtime-tag-at-dreamleague-season-30/) · [Результат отбора](https://liquipedia.net/dota2/DreamLeague/30/South_America) · [Заявка PandaScore](https://api.pandascore.co/tournaments/22178/rosters) · [Первая карта финала](https://www.opendota.com/matches/9046771209)

| Роль | Игрок | PandaScore player ID | Steam account ID |
| --- | --- | ---: | ---: |
| Carry | Parker | 32799 | 1171243748 |
| Mid | SLATEM$ | 45840 | 383867949 |
| Offlane | Frank | 10747 | 252737052 |
| Semi Support | Asao | 43514 | 395770377 |
| Hard Support | MoOz | 10050 | 349310876 |

### Yellow Submarine, CyberHero и GamerLegion

- **Yellow Submarine.** Для DreamLeague 30 указан prblms · `417235485`. С ним совпала пятёрка на двух проверенных картах квалификации. На трёх последних про-картах играл mrls · `333351042`. Оба аккаунта известны. Участие prblms в конкретной серии следует сверить по заявке встречи. [Список на DreamLeague 30](https://stadiro.com/esports/dota2/teams/yellow-submarine/) · [Карта с prblms](https://www.opendota.com/matches/9046321923) · [Карта с mrls](https://www.opendota.com/matches/9089886596)
- **CyberHero.** Игрок `Wein` из прежней заявки и `sematary` в списке турнира имеют один аккаунт `1682179459`. Он сыграл в составе той же пятёрки на трёх проверенных картах финала второго дивизиона. [Карта финала](https://www.opendota.com/matches/9098485245)
- **GamerLegion.** Пятёрка совпала. Турнирный список указывает Bignum на четвёртой и Speeed на пятой позиции. В карточке rdy.gg позиции наоборот. Интервью Speeed подтверждает его роль пятой позиции осенью 2026 года. Для подтверждения ролей на серии нужна заявка или проверка владельцем. [Карточка rdy.gg](https://rdy.gg/en/dota2/teams/765) · [Интервью Speeed](https://www.youtube.com/watch?v=6kxxiSa7tWY)

В общем реестре сохранены 15 прежних и ожидаемых пятёрок, аккаунты, роли, расхождения и доказательства по проверенным картам. Имя отчёта `s309-dl30-roster-cross-check-r1.json`, SHA-256 `10bfc20dce34140e95d417a0f729cdeaa99a24e1264fc1853daf7dddba21d05d`.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get-report s309-dl30-roster-cross-check-r1.json .tools/dl30-roster-cross-check-copy.json
```

## Данные и повтор

Отчёт в общем реестре — `s309-dl30-lineup-readiness-r2.json`, SHA-256 `c7c3c4c6cb79451a7c93b3db6f9ecf6d7864fa885a35a822bd51d655bb9633b5`. Нормализованный ответ PandaScore по заявкам доступен по SHA-256 `0836d22246b529957c9519bb234fe5845afcdfb9512e8552afd78057c37d1491`. Отчёт содержит даты получения и хэши источников, состояние по каждой команде и ссылки на сохранённые записи БД.

Повтор на ПК1 использует сохранённую папку источников и PostgreSQL только для чтения. Для новой проверки каталог собирается штатным `capture-dl30-swiss-stage.mjs`. Время проверки должно быть позже сохранённых ответов, а имя файла вывода свободно.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get 0836d22246b529957c9519bb234fe5845afcdfb9512e8552afd78057c37d1491 .tools/dl30-roster-copy.json
node --env-file=.env tools/research/dl30-lineup-readiness.mjs .tools/s304-dl30-stage-1795985210308 .tools/dl30-roster-copy.json 0836d22246b529957c9519bb234fe5845afcdfb9512e8552afd78057c37d1491 2026-11-29T20:48:00.000Z .tools/dl30-lineup-replayed.json
```
