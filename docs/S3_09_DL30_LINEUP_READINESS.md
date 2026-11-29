# Готовность заявок DreamLeague 30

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

## Данные и повтор

Отчёт в общем реестре — `s309-dl30-lineup-readiness-r2.json`, SHA-256 `c7c3c4c6cb79451a7c93b3db6f9ecf6d7864fa885a35a822bd51d655bb9633b5`. Нормализованный ответ PandaScore по заявкам доступен по SHA-256 `0836d22246b529957c9519bb234fe5845afcdfb9512e8552afd78057c37d1491`. Отчёт содержит даты получения и хэши источников, состояние по каждой команде и ссылки на сохранённые записи БД.

Повтор на ПК1 использует сохранённую папку источников и PostgreSQL только для чтения. Для новой проверки каталог собирается штатным `capture-dl30-swiss-stage.mjs`. Время проверки должно быть позже сохранённых ответов, а имя файла вывода свободно.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get 0836d22246b529957c9519bb234fe5845afcdfb9512e8552afd78057c37d1491 .tools/dl30-roster-copy.json
node --env-file=.env tools/research/dl30-lineup-readiness.mjs .tools/s304-dl30-stage-1795985210308 .tools/dl30-roster-copy.json 0836d22246b529957c9519bb234fe5845afcdfb9512e8552afd78057c37d1491 2026-11-29T20:48:00.000Z .tools/dl30-lineup-replayed.json
```
