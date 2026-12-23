# Источники данных и техническая проверка

## Классификация BLAST Slam IX China Qualifier

23 декабря 2026. Сетка Valve и протоколы OpenDota подтверждают карты
9046963442 и 9047006372, серию 1155167, команды 9351740/10233176 и
участие Monet 148215639 / JT- 138857296 на Dire. Liquipedia связывает
встречу с закрытой квалификацией BLAST, Spectral перечисляет точные ID.
Результат — достаточно оснований для отдельного проверенного допуска
этих двух карт в описательную историю. Причина excluded именно у лиги
20389 неизвестна. Исходную отметку поставщика нельзя молча переписывать.

[Контракт допуска](REVIEWED_QUALIFIER_ELIGIBILITY.md) описывает ограниченное
расширение правила. [Отчёт проверки](evidence/blast-20389-classification-review-20261223.json)
опубликован в общем реестре. [Просмотренные ID](evidence/blast-20389-exposure-published-20261223.json)
зарегистрированы для обоих ПК. [Отдельный допуск реализован и проверен
во временной БД](REVIEWED_QUALIFIER_ELIGIBILITY.md#реализация-и-проверки):
две карты, 20 участников, повтор без дубликатов, исходный tier сохранён.
[Рабочий импорт выполнен на VPS в 13:31 UTC](REVIEWED_QUALIFIER_ELIGIBILITY.md#установка-на-vps).
Обе карты читаются через описательный источник приложения, повтор не создаёт
дубликаты. Пакет и квитанции доступны в общем реестре. Октябрьская история
не доказывает текущую пятёрку.

В 13:49 UTC [закрытый этап дополнен до 14 карт](REVIEWED_QUALIFIER_ELIGIBILITY.md#рабочий-импорт-всего-закрытого-этапа).
Уточнение предыдущей проверки — все 14 протоколов содержат адрес реплея.
Семь ссылок с доменом replay413.dota2.com.cn не попали в очередь из-за
фильтра домена. Отдельная проверка с VPS подтвердила на этих картах
сборку 6962 (7.41f), включая обе карты Novus. В 14:17 UTC [проверены
привязки всех 14 карт](REVIEWED_QUALIFIER_ELIGIBILITY.md#китайский-сервер-реплеев-на-vps).
Китайский сервер выбирается только по точному совпадению исходного URL с
доменом, кластером 413, ID карты и salt из протокола.

## Импорт карты sheep на VPS

23 декабря 2026, 13:09 UTC. Карта 9042638644 импортирована в
dota_descriptive_history. [Квитанция сервера](evidence/novus-october-deployment-20261223.json)
подтверждает 1 импорт и 0 новых карт при повторе. Операторское
подключение проверило 10 участников, статус accepted и аккаунт
195072449 в слоте 132. При первом импорте адрес replay413.dota2.com.cn
не распознан. После обновления очереди заголовок показал сборку 6958.
[В 14:16 UTC подтверждён патч 7.41f](evidence/descriptive-replay-origin-read-20261223.json).

Перед импортом [опубликованы раскрытые ID](evidence/novus-october-exposure-published-20261223.json).
Снимок охватывает все 288 полученных сводок и 114 серий. В обучающие
или независимые выборки эти данные автоматически не добавлялись.

В общем каталоге доступны batch-20359.json,
novus-october-deployment-20261223.json и
novus-october-exposure-published-20261223.json. Пакет можно скачать
штатным shared-research-artifact.mjs get-report или get по SHA
`2da71e274e4a06dd844801f32f7e44415dcf877a474edc6c99f91dfe51ec9762`.
Оба ПК читают импортированную карту через прежний источник архива.
Карты Monet/JT- позднее добавлены через отдельный проверенный допуск, см. выше.

## Novus Gaming, проверка 23 декабря 2026 года

При подготовке импорта обнаружено различие классификации лиг.
Свежий OpenDota /leagues помечает 20389 (BLAST Slam IX China Qualifier)
как `excluded`, а 20359 (DreamLeague Season 30 Qualifiers) как
`professional`. На момент первичной проверки правило блокировало карты
9047006372 и 9046963442. Последующий проверенный допуск описан выше;
классификация поставщика не изменена.

Для sheep подготовлен и проверен пакет карты 9042638644, серия 1154059.
Steam32 195072449 присутствует в слоте 132. Пакет сохраняет оригиналы
списка лиг, героев, сводки из 288 карт и выбранного протокола.
В списке 62 другие карты имеют неизвестный ID одной из организаций.
Импортёр исправлен для допуска таких строк сводки. Для выбранной карты
сохраняется точная сверка ID команд, времени, длительности и исхода.
Адрес реплея не попал в манифест из-за фильтра домена. [Отчёт подготовки](evidence/novus-october-import-review-20261223.json)
содержит SHA пакета и список просмотренных карт/серий для последующей
регистрации раскрытий. На момент этой проверки все три карты отсутствовали
в описательной БД VPS; результаты последующих импортов приведены выше.

Дополнительная [сверка истории игроков](evidence/novus-player-history-20261223.json)
содержит параметры запросов, время получения и SHA-256 ответов.
В STRATZ за 1–22 декабря Monet 148215639 вернул 0 карт, JT- 138857296 —
55, sheep 195072449 — 104 на двух страницах (100 + 4). Все ID карт
уникальны и лежат в заданном интервале. Ни у одной нет положительного
ID лиги. В ответах встречаются RANKED и DIRE_TIDE. OpenDota с фильтром
турнирного лобби за последние 30 дней вернул пустые списки для всех трёх.
Это ограничение доступной истории, а не доказательство отсутствия игр.

Контроль Undyne_ 191597529 теми же турнирными фильтрами возвращает
декабрьские карты в обоих API. При запросе последних турнирных карт
без ограничения декабрём STRATZ вернул для Monet и JT- карту 9047006372
от 16 октября 03:22 UTC (лига 20389), для sheep — 9042638644 от
13 октября 04:43 UTC (лига 20359). Для Monet эти карты вернул и OpenDota.
В локальной БД последние pro-карты этих аккаунтов датированы 15–17 июня.
Осенний пробел следует проверить отдельно. Наличие ID лиги само по себе
не разрешает включение карты в профессиональную статистику или обучение.

Для заявки PandaScore 139152 на этапе 22648 в доступных лигах общего
реестра за 30 дней не найдено карт с полным составом по названию.
Проверка по предоставленному ID команды 10233176 дала разные срезы.

* [Valve](https://www.dota2.com/webapi/IDOTA2Teams/GetSingleTeamInfo/v001?team_id=10233176&get_dpc_info=true)
  вернул четыре аккаунта, включая 148215639. В [истории OpenDota](https://api.opendota.com/api/teams/10233176/matches)
  были только две карты от 29 августа.
* В STRATZ за 30 дней нашлась [карта 9143202104](https://stratz.com/matches/9143202104)
  от 14 декабря, 13:47 UTC, лига 19928. На стороне Dire под этим ID
  играли 165918998, 141279485, 179583319, 174308403 и 137392650.
  Среди них нет кандидатов из локального каталога для Monet (148215639),
  JT- (138857296) и sheep (195072449). По этой карте нельзя подтвердить
  участников заявки квалификации.
* [Сетка Valve 19928](https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=19928&delay_seconds=0)
  от 23 декабря 10:56 UTC содержит 202 записи серий. С ID 10233176
  есть только одна, против 9292629 на карте 9143202104. За 19–20 декабря
  UTC нет ни одной серии. SHA-256 ответа
  `1c196b26212a889120fd340c601fd642d9a2264c83ac1950c281cc36086749f6`.
  В [сверке 16 других лиг](evidence/tournament-map-coverage-20261222.json)
  ID 10233176 отсутствовал в списке кандидатов. При повторном запуске
  `scanValveGrid` с этим дополнительным ID по сохранённым сеткам проверены
  хеш расписания и метаданные источников. Результат по десяти встречам
  этапа остался прежним. В их интервалах 35 записей серий, 38 карт,
  совпадений нет. Во всех 273 записях 16 сеток ID 10233176 не встретился.
  Это не исключает выступления с другим тегом или вне проверенных лиг.
* Запрос подробностей игры 742569 в PandaScore вернул HTTP 403. Для
  проверки нужны карты именно серий 1872181 и 1872187, с проверкой
  соперников и этапа. Связи игроков и организаций не изменялись.

## Публичные ники Steam

В S2-01 сервер проверяет только несопоставленные числовые аккаунты на
нужной стороне повторяющейся пятёрки. [Справка Steam](https://help.steampowered.com/en/faqs/view/56C6-D584-CC80-4EB2)
описывает историю до десяти имён и возможность её очистить. Публичный
адрес `https://steamcommunity.com/profiles/{Steam64}/ajaxaliases/`
проверен 23 декабря 2026 года. Это ресурс веб-интерфейса, его формат
может измениться. Пустая или недоступная история не опровергает личность.

* Steam64 вычисляется из Steam32 через BigInt. URL не поступает от пользователя.
  Клиент не отправляет cookies и не следует перенаправлениям. Принимает
  только JSON по ожидаемому адресу, до 16 КиБ, до 10 строк. Таймаут 3,5 с.
* Счётчик `steam-aliases` в provider_quotas независим от OpenDota. Внутренние
  пределы на общий сборщик составляют 12 запросов в минуту, 80 в
  день и 1600 в месяц. При 429 и 5xx действует Retry-After, по умолчанию
  минута. На VPS используется steam_aliases.provider_quotas с отсчётом
  дня и месяца по UTC. Повторов внутри одного вызова нет.
* [Фоновая проверка](AUTOMATIC_UPCOMING_PREPARATION.md#фоновая-проверка-steam)
  хранит Steam32, время, состояние повторов и SHA-256 от JSON-массива
  [Steam32, нормализованный ник] только для точных совпадений с заявкой.
  Форма сверяет эти значения со своей текущей заявкой. Ник нормализуется
  через NFKC, удаление пробелов по краям и нижний регистр. Контрольная сумма
  не обеспечивает анонимность. Открытая история и остальные ники в БД
  не записываются. Поле `observedAt` означает время получения списка.
  Локализованное время смены ника не используется.
* На старой установке без схемы steam_aliases остаётся поиск одного нового
  профиля за подготовку с кэшем до часа в памяти API и локальным лимитом.
  При ошибке чтения существующей схемы API пропускает подсказки Steam.
* Для отображения [хода проверки](AUTOMATIC_UPCOMING_PREPARATION.md#статус-аккаунтов-в-форме-команды)
  хранится один снимок текущей очереди. Для каждого ID сохраняются контрольные
  суммы заявки и набора проверяемых ников. При успехе сохраняются суммы
  проверенных наборов и подмножества с совпадениями. Старый ответ или
  иной набор имён требует повторной сверки. Один запрос Steam может
  обслуживать несколько заявок с разными результатами.
* Источник `steam_alias` не удостоверяет личность, принадлежность к команде,
  роль или доступность ника на дату карты. Он не используется при расчёте
  статистики, обучении и прогнозировании.

[Проверка на 16 повторяющихся пятёрках](AUTOMATIC_UPCOMING_PREPARATION.md#проверка-прежних-ников-steam).

## Профессиональные ники Liquipedia

Источник — участники [Liquipedia Dota 2, Module:IngameID/data](https://liquipedia.net/dota2/Module:IngameID/data).
Встроенная [выборка](../apps/api/src/modules/upcoming/liquipedia-player-ids.json)
содержит 19 пар «ник и Steam32» для 18 написаний. Отобраны отдельные
записи, изменены структура и формат. Данные выборки распространяются
по [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).
Время последнего обновления выборки указано в UTC. Исходные 18 пар
проверены 22 декабря 2026 года в 21:37 UTC. Полнота базы и актуальность аккаунта
для конкретного турнира не гарантируются.

23 декабря 2026 года в выборку добавлена пара Jy и 303615577 из
[модуля Liquipedia](https://liquipedia.net/dota2/Module%3AIngameID/data).
Отдельный [справочник псевдонимов](../apps/api/src/modules/upcoming/reviewed-professional-aliases.json)
связывает имя Crash из заявки PandaScore 52474 с Jy на основании
[карточки CyberScore](https://cyberscore.live/en/players/jy/).
В ответе PandaScore /players/52474 и карточке CyberScore совпало имя
Cheng Jia Ying. Это ручная проверка источников. Автоматического сбора
псевдонимов с сайтов нет. Профиль игрока и глобальные связи не меняются.

### Cloud Rising, проверка 23 декабря 2026 года

* В заявке PandaScore 22648 игрок 42443 — Li Qiancheng, Undyne.
  [CyberScore](https://cyberscore.live/en/players/qc/) указывает то же имя,
  команду и написание Undyne_. В [модуле Liquipedia](https://liquipedia.net/dota2/Module%3AIngameID/data)
  этому написанию соответствует 191597529. Второй ID 136342177 для Undyne
  не участвовал в найденной пятёрке. Принадлежность обоих ID одному человеку
  не установлена.
* Игрок 57770 — Zhang Wendi, N1nelie. [CyberScore](https://cyberscore.live/en/players/yumeyume/)
  приводит также Yumeyume-. В [карточке Valve](https://www.dota2.com/webapi/IDOTA2Teams/GetSingleTeamInfo/v001?team_id=9886289&get_dpc_info=true)
  и [OpenDota](https://api.opendota.com/api/players/373667079) этому нику
  соответствует 373667079. Запись Valve проверена 23 декабря в 00:52 UTC.
* Для 52541 (根性 Nanami) в заявке нет имени. [OpenDota](https://api.opendota.com/api/players/435460860)
  подписывает оставшийся аккаунт как 根. [Профиль с тем же ником](https://esportsresults.com/player/nanami-52541)
  упоминает 7AVAGE. Без связи с числовым аккаунтом этого недостаточно.

При подготовке заявки и поиске по имени API сверяет ник с локальным
индексом. Нормализация включает NFKC, регистр и крайние пробелы.
Разные ID с одним ником остаются отдельными вариантами. Для точного
совпадения длиной от четырёх символов показывается также отдельная
подсказка, если добавление или удаление конечного подчёркивания даёт
другой известный ID. Ник в ней сохраняет исходное написание.
Проверенные привязки имеют приоритет. Если есть только подсказка
Liquipedia, выбор вызывает штатную проверку числового аккаунта.
Кандидат содержит дату сверки и SHA-256 нормализованного снимка.
Эти данные не подтверждают команду, роль, владение несколькими аккаунтами
или известность состава на дату исторического матча.

### Обновление из разрешённой выгрузки

Встроенная выборка работает без сетевого доступа. [Условия Liquipedia](https://liquipedia.net/api-terms-of-use)
предусматривают доступ к данным приложений через LiquipediaDB с разрешением.
Сервис не обходит HTML и не вызывает MediaWiki API. Синхронизация с
LiquipediaDB не настроена. Для расширения можно взять разрешённую выгрузку
в виде JSON-массива объектов с полями `accountId` и `name` типа string
или строк данных модуля с числовым ключом в кавычках и полем `player`.
Допустимы текстовые `flag` и `playerlink`. Конвертер читает литералы,
не запускает Lua и отклоняет незнакомый формат строки целиком.

После сборки API пример команды для PowerShell выглядит так. Дату замените
на фактическое время проверки выгрузки.

```powershell
node tools/preparation/import-liquipedia-player-ids.mjs .tools/reviewed-players.json 2026-12-22T21:37:41.000Z .tools/player-directory.json
```

Файл назначения должен быть новым. Сверьте число записей, число ников и
SHA-256 из вывода. Переменная окружения API `LIQUIPEDIA_PLAYER_IDS_FILE`
задаёт абсолютный путь к полному снимку. Он заменяет встроенную выборку
после перезапуска API. Пределы составляют 8 МиБ и 50 000 строк данных.
При ошибке файла API выдаёт предупреждение и использует встроенные данные.
Для возврата к ним удалите переменную и перезапустите API.

## PandaScore — страницы предстоящих встреч

S1-16/schedule-pages использует документированные `page`/`per_page` ([официальная справка](https://developers.pandascore.co/docs/getting-started)), фиксированную сортировку `scheduled_at,id` и по 20 строк. Предел 50 страниц — собственный бюджет приложения. Страницы загружаются по явному действию и кэшируются отдельно на 5 минут с общей постоянной квотой. Пустая/короткая страница не является доказательством исторической полноты; при обновлении события могут сдвигаться между страницами. Никакого автоматического обхода всего календаря. Источник страниц 2–50 сохраняется отдельно от замороженного V1 page-one evidence и используется для расписания/составов/сравнения. [Контракт и проверки](S1_16_SCHEDULE_PAGES.md).

## Ranked hero practice — разрешённый отдельный источник

**STRATZ enrichment2026-11-06:** [дополнение известных карт](S2_07_STRATZ_ENRICHMENT.md) реализовано. Ручная owner-кнопка до20 известных OpenDota IDs/5 bounded match(id) requests, отдельные immutable receipts/пер-карта cache. Live Dendi20/20 core agreement, estimated position19/20/provider version20/20,5 HTTP/0 повторных; исходные197 игр/WR сохранены. Самостоятельная STRATZ history по-прежнему availability-only. Ни объединения denominators, ни канонического patch inference/эффекта на V1.

**STRATZ validation2026-11-06:** [контроль истории и известных карт](S2_07_STRATZ_VALIDATION.md) завершён, [evidence](evidence/s2-07-stratz-validation.json).6 verified account latest20 controls не дали recent ranked; точные30-day readers Topson/Stormstormer пустые. При этом4 уникальные Dendi карты через match(id) совпали с OpenDota по identity/hero/side/outcome/times, добавлены estimated position и provider version190. Exact-ID player history той же карты пуста; причина неизвестна.10 HTTP200/cap12,0 retries; менялась только STRATZ quota. Отдельные STRATZ hero statistics не включены: discovery/pagination не подтверждены. Следующий предлагаемый срез — bounded enrichment уже известных OpenDota IDs с отдельной provenance, без изменения N/WR/V1.

**Текущий описательный блок2026-11-06:** [hero summary](S2_07_RANKED_HERO_SUMMARY.md) вычисляет raw N/wins/nullable WR/recency только из одного validated OpenDota v2 observation; в реальной карточке Dendi197 игр/25 героев,0 новых provider HTTP. Source/time/cap/unknown context видны, pub/pro/providers не объединяются. STRATZ и legacy v1 остаются без hero statistics. Отсутствие history не означает отсутствие опыта. V1/модели неизменны. Предыдущие checkpoint-результаты ниже относятся к своим датам.

**S2-07/ranked-coverage-control2026-11-06:** [OpenDota v2](S2_07_RANKED_COVERAGE_CONTROL.md) подтвердил197 ranked-карт Dendi70388657/25 героев из200 полученных,3 outside_window. Исправлен общий project defect: explicit columns заменяли defaults, поэтому v1 не получал hero/duration. Official OpenDota route semantics проверена, regression red→green; old immutable v1 payload сохранён, v1 cache stale до ручного v2 refresh с прежними lease/cooldown guards. Сравнение200 общих IDs обеих проекций не выявило core-field conflicts. STRATZ того же аккаунта ranked0; другие два аккаунта не дали ranked OD. Всего10 API HTTP200/cap10,0 retries. [Evidence](evidence/s2-07-ranked-coverage-control.json).1 genuine captured pub observation сохранён с исходными clocks/SHA; pro import0. Непустой контроль относится к OpenDota v2/одному account, не всем источникам. Следующий срез — hero-summary.

**S2-07/reader-ui2026-11-06:** [в карточке игрока](S2_07_RANKED_PRACTICE_UI.md) доступны источник/период/coverage и ручное обновление. Collapsed/read/source switch/replay не запускают внешнюю загрузку. Live Yatoro/Collapse:1 OD HTTP и0 на остальные проверки, empty остаётся unknown coverage; [evidence](evidence/s2-07-ranked-ui.json). Ни геройских процентов, ни переноса в V1 пока нет. Следующий срез — bounded непустой ranked контроль verified аккаунта.

**S2-07/source-reader2026-11-05:** [optional backend reader/cache](S2_07_RANKED_PRACTICE_READER.md) реализован. Дополнительный контроль Yatoro/Collapse дал3 пустые ranked выдачи;2 unfiltered latest-visible queries обоих источников согласованно вернули Yatoro9071885340 (2026-11-01, Practice/Captains Mode), что не является ranked sample. Live owner API сделал1 обновление и0 HTTP на cache read/replay. Всего6 HTTP200 в этом срезе; [evidence](evidence/s2-07-ranked-reader.json). Непустое ranked coverage остаётся unknown; statisticsEnabled:false, UI/hero WR следующий срез. Все provider calls имеют shared durable budget; нет автозагрузки при pro report.

**S2-07 source spike2026-11-05:** владелец выбрал отдельную проверку на время ожидания V1. 6 verified accounts, 13 HTTP200 (1 STRATZ schema +12 history), 0 returned matches за30 суток при lobby7/mode22. Это не доказательство нулевого опыта или закрытой истории: причины пустых ответов и фактическое покрытие unknown, поля непустых pub-карт и пагинация не проверены. В STRATZ один из шести профилей имеет isStratzPublic=true, но тоже пуст. [Запросы, контракт блока и ограничения](S2_07_RANKED_PRACTICE_SOURCE.md), [evidence](evidence/s2-07-ranked-source-audit.json). Существующие durable quotas соблюдены; только2 quota tables изменились, pub import0. Следующий срез — optional source-reader/cache/coverage; V1 Elo не меняется.

Историческое решение до spike:

Уточнение владельца2026-11-02: паблики verified игроков можно анализировать отдельно и исследовать как признаки будущей pro-модели; [границы](../TECHNICAL_SPEC.md), §0.8. Официальная [OpenDota OpenAPI-схема](https://api.opendota.com/api) описывает player match history и hero aggregates; перед интеграцией требуется bounded audit ranked/mode/date/role filters, полноты и доступности конкретных аккаунтов. Наличие endpoint не доказывает покрытие нашей выборки. [Dota2ProTracker](https://dota2protracker.com/) отдельно описывает данные высокорейтинговых и профессиональных матчей; это пример доступного аналитического контекста, не доказательство прироста точности нашей модели или разрешение массового scraping. Личные pub-данные в этой задаче не загружались, токены не использовались. No pub/pro pooling, no lifetime aggregate in historical features, verified account links only.

## STRATZ — авторизованный pilot2026-11-02

Владелец добавил `STRATZ_API_TOKEN` и продолжил предложенный bounded pilot. Запросы шли на стандартный `https://api.stratz.com/graphql` с собственным Bearer, без public Explorer key. [План, SHA, реальные ответы и сверка](evidence/stratz-owner-pilot-2026-11-02.json). Production adapter остаётся OFF; рабочая БД не подключалась и не менялась.

До HTTP зафиксирован20-map plan:3 равномерных временных ранга каждой из4 historical leagues +4 DreamLeague25 warmup +4 recent maps. Всего7 лиг,2021–2026; выбор по ID/league/start, без выбора по исходам. OpenDota file/payload SHA, MatchSchema и положительная professional/premium классификация проверены. Это целевая выборка доступного корпуса, не репрезентативная оценка всех турниров STRATZ.

| Проверка | Результат |
|---|---:|
| Возвращённые single-map responses | 20/20 |
| Полные numeric lineups/native slots/10 разных героев | 20/20 |
| Совпали account IDs/герои/стороны | 20/20 |
| Совпали start/outcome/duration/league/series/team references | 20/20 |
| Позиции заполнены у всех10 | 20/20 |
| gameVersionId разрешён в название патча | 20/20 |
| 10 source picks совпали с финальными героями/сторонами | 20/20 |
| Raw draft events | 24 у каждой карты:10 picks/14 bans |
| Карты с конфликтами проверенных полей | 0/20 |

Patch distribution:7.29d×2,7.30d×1,7.32c×3,7.34d×3,7.37×3,7.37e×2,7.38×2,7.41f×4. Constants189, latest190/7.41f, raw SHA совпадает с прежним публичным запросом. Это заполненная retrospective map classification; точный Valve deployment time/client6969 correspondence и pre-start availability не доказаны.

**Доступ и лимиты:**28 HTTP200/max36, retries0,429/5xx0. Один ответ содержит GraphQL ADMIN_REQUIRED: bulk `matches(ids:...)` требует admin и с owner token; single `match(id)` доступен20/20. Headers всех ответов показывают8/sec,150/min,1500/hour,15000/day — отличаются от старого FAQ ниже. Pilot spacing1.2s ограничивал поток примерно50/min. HTTP attempts и quota cost не считаются автоматически равными. Future client обязан учитывать актуальные headers/Retry-After и все интервалы quota; pilot прекращал бы новые запросы при403/429/5xx.

**Расписание и заявки:**future leagues take5→0; ongoing take5→5 AMATEUR leagues с NULL names/nodes[]. У17765 есть16 tableTeams, registered members0 и nodes0;20395 вернул leagueNULL. Ongoing запрос без pro tier filter — не перепись всех текущих pro турниров. Подтверждённого расписания/заявки нужной будущей встречи нет. Существующие schedule providers сохраняют свою роль. Team9964962 GamerLegion вернул9 членов с first/last match dates — история участия, не гарантированная будущая пятёрка; первые5 строк автоматически не выбирались.

Итог: STRATZ подходит для следующего read-only enrichment slice — версия карты, позиционные аннотации и draft detail, с source/SHA/clocks/conflicts и отдельным opt-in. Named backend client/Zod, durable quotas и field provenance ещё не реализованы; автоматического импорта или patch promotion нет. Принятие per-map patch proof в strict registry требует отдельного review. E0/E1 artifacts не менялись; E1 collector/scoring guard остаётся запланирован, actual evaluation не раньше10.11 03:00 МСК.

Data-only pilot: production code/SQL/dependencies не менялись, поэтому pnpm/DB/E2E/Python suites не повторялись. Реально проверены source hashes,20 deterministic comparisons, observed bulk denial/headers и frozen E1 SHA. Raw responses/request documents/helpers остаются в ignored `.tools/stratz-owner-pilot-20261102/` и `.tools/stratz-owner-pilot*.mjs`; exact-byte replay требует локальный архив.

## STRATZ — проверка документации и публичного Explorer2026-11-02

По запросу владельца выполнен отдельный source review; production STRATZ остаётся OFF. Это не внедрение адаптера и не смена frozen E1 protocol. [Evidence: реальные HTTP, SHA, схема и сравнение карты](evidence/stratz-api-review-2026-11-02.json). Рабочая БД не подключалась/не менялась; ключ STRATZ в проверенных env-переменных отсутствует.

Проверены [официальная API-страница](https://stratz.com/api), опубликованный ею [GraphiQL Explorer](https://api.stratz.com/graphiql), официальная GitHub knowledge-base. Обычный browser renderer в этой сессии недоступен из-за MXC startup error; исходные HTML/API responses получены разрешённым прямым HTTPS. Explorer публично содержит собственный fetch endpoint; он использовался только для ограниченной read-only проверки, не переносился в приложение и не публиковался в manifest. Для интеграции нужен собственный токен владельца.

Реально получено9 HTTP200:3 GET (API page/Explorer/FAQ),6 GraphQL POST (schema/constants/bulk matches/league/future leagues/single match). HTTP200 не равен успеху GraphQL: bulk `matches(ids:...)` вернул `User is not an admin.`, data.matches NULL. Одиночный документированный `match(id:...)` успешно вернул выбранную карту. Нельзя обещать, что batch query доступен default-token. Все raw responses с SHA сохранены локально в ignored `.tools/stratz-review-20261102/`, публичный manifest не содержит ключ Explorer.

### Подтверждённые возможности и ограничения

| Наша задача | Найдено в актуальной схеме | Реальная проверка / предел вывода |
|---|---|---|
| Карта, игроки, стороны, герои | `match`, `MatchType.players`, `steamAccountId`, `playerSlot`, `isRadiant`, `heroId` | У8182423670 все10 numeric аккаунтов/героев/сторон совпали с сохранённым OpenDota; N=1, не общий coverage audit |
| Позиции и линии | `MatchPlayerType.position/lane/role/roleBasic` | POSITION_1..5 заполнены у10 игроков; это provider annotation завершённой карты, не официальное назначение роли до игры |
| Драфт | `pickBans`, `isPick/heroId/order/isRadiant/playerIndex` | 24 события=10 picks+14 bans; выбранные герои/стороны совпали с финальными. В MatchStatsPickBanType нет event timestamp или publication clock; полноценный исторический draft-as-of не доказан |
| Патч карты | `MatchType.gameVersionId`, `constants.gameVersions{id,name,asOfDateTime}` | Карта8182423670→179→7.38; каталог189 версий, последняя по дате190/7.41f. Все5 последних catalog dates — UTC midnight: это не доказательство точного deployment time или client6969→7.41f |
| Расписание | `leagues(request:{isFutureLeague,...})`, `league.nodeGroups.nodes{scheduledTime,actualTime,teamOneId,teamTwoId,hasStarted,isCompleted}` | Запрос5 будущих лиг дал пустой список; league17765 дал nameNULL/tierPROFESSIONAL/nodeGroups[]. Покрытие расписания нужного турнира не подтверждено; не делать вывод, что будущих матчей вообще нет |
| Участники турнира и зарегистрированные игроки | `league.tables.tableTeams{teamId,members{leagueId,teamId,steamAccountId}}`, members имеет тип LeagueRegisteredPlayerType | Путь подтверждён introspection, payload registrations не проверен. Нет времени публикации регистрации; заявка на турнир не гарантирует пятёрку конкретной карты |
| Состав команды / история участия | `team.members{steamAccountId,firstMatchId,firstMatchDateTime,lastMatchId,lastMatchDateTime}` | Даты участия не равны объявлению будущего состава; не назначать пять ролей автоматически |
| Статистика героев, пар и контрпиков | `heroStats.matchUp`, `heroVsHeroMatchup`, position/bracket/week filters | У этих агрегатов не обнаружен league/pro-only аргумент; не подменять ими наши pro-only counts. Считать по проверенным pro maps или отдельно маркировать внешнюю общую мета-статистику |
| История игрока | `PlayerMatchesRequestType.leagueIds/startDateTime/endDateTime/gameVersionIds/positionIds/...` | Есть подходящие фильтры, но map pro eligibility всё равно проверять отдельно |

Схема содержит513 типов. В `LeagueRegisteredPlayerType` отсутствуют временные поля; у team member есть только first/last match timestamps, у draft event — order без времени. Поля `parsedDateTime/statsDateTime` относятся к обработке и не подтверждают публикацию состава до старта. `isStats` означает внутренний фильтр качества STRATZ, **не** профессиональный матч. `constants.proSteamAccounts` по описанию включает также стримеров, **не** является pro-map proof.

Поля winRates/predictedWinRates/IMP — оценки поставщика. Не использовать их как verified outcome, не выдавать за вероятность нашей независимо проверенной модели и не подмешивать post-match данные целевой карты в pre-match признаки. Совпадение двух API полезно для обнаружения расхождений, но не гарантирует независимость их upstream sources.

### Доступ и лимиты

STRATZ описывает API как бесплатный и рекомендует собственный токен после Steam login: [официальный FAQ токенов](https://github.com/STRATZ-Esports/knowledge-base/issues/37). [FAQ лимитов](https://github.com/STRATZ-Esports/knowledge-base/issues/15), обновлённый2021-11-22, указывает Default20/sec,250/min,2000/hour,10000/day; Individual20/sec,250/min,4000/hour,20000/day. Это опубликованные старые значения, не измеренный лимит нашей учётной записи в2026. Проверить актуальные My Tokens/ответы после входа, учитывать все интервалы и Retry-After. Не задавать лимиты по сторонним wrapper README.

[FAQ условий](https://github.com/STRATZ-Esports/knowledge-base/issues/31), также старый: для Default требуется ссылка на источник, для повышенных token types описаны referral requirements. Полные актуальные условия лицензирования/хранения/redistribution здесь не подтверждены. Не считать слово free разрешением на любую перепубликацию. Старые REST wrappers не брать за контракт: официальный сайт сообщает о переходе на GraphQL.

### Рекомендация для проекта

Сохранить OpenDota основным источником, STRATZ проверять как дополнение для per-map patch label, позиционных аннотаций и draft detail. Расписание PandaScore/BALLDONTLIE пока не заменять: STRATZ имеет подходящие schema fields, но нужное покрытие не показано. Для будущих игр сохранить собственные pre-start snapshots доступной заявки/состава; manual hypothetical lineups остаются допустимым вводом и не требуют поиска старого объявления. Исторические reconstructed карты держать в явном research cohort.

Следующий возможный STRATZ pilot: собственный `STRATZ_API_TOKEN` в локальной `.env`, повтор auth/schema/limits;10–20 заранее выбранных локальных pro maps разных дат/патчей через single-map reader; отдельная проверка одной нужной future league, registered roster и изменения snapshot до старта. Отчёт должен дать coverage/conflicts по каждому полю и точные clocks. Не включать fallback/import автоматически, не менять старый E0/E1 dataset или его frozen settings. Текущий следующий implementation slice остаётся E1 collector/scoring guard, пока владелец не выберет интеграцию STRATZ.

## S3-01 E1 — identity/series completion2026-11-02

31 account ID подтверждён двумя прежними SHA-bound `/proPlayers`, последний223342537 — одним новым HTTP200 `/players/{id}` через штатный client. Current numeric identity не является историческим lineup knownAt. Один публичный HTTP200 Valve GetLeagueData17765 подтвердил пять explicit series_type0→BO1 через numeric series/map/team IDs и node_type1; pinned protobuf SHA сохранён. Policy v3 различает явный0 и отсутствующее значение. Новых map HTTP0. Зарегистрированы32 players/proofs и94 серии; reimport196 + replay196 duplicate. Итог232 pro maps/2320 resolved slots/197 players/122 canonical series, outcomes/players/heroes/teams/series232/232; patch registry/datasets/models0. Remote completeness unknown, historical availability не доказана. [Применение и источники](S3_01_E1_LINKS.md), [manifest](evidence/s3-01-e1-links.json). Следующий раздел сохраняет прежний checkpoint до этих изменений.

## S3-01 E1 — warmup corpus import2026-11-02

По pinned plan получены196 полных OpenDota responses DreamLeague25/league17765 и3 reference snapshots. До импорта source audit8 карт дал10 HTTP200. Capture:201 attempts (199×200/2×429), cooldown/Retry-After соблюдены;200 primary attempts и отдельный recovery последней карты1 из max3. Импорт196 новых pro-карт/verified outcomes, replay196 duplicate без новых HTTP. Рабочий корпус232 pro maps/2320 slots;32 source accounts пока unknown,94 provider-серии требуют canonical provision. Identity registry165 proofs/revision330, patch registry/datasets/models0; source knownAtNULL сохранён, historic availability не доказана. [Полный результат и SHA](S3_01_E1_IMPORT.md).

## S1-07 — client mapping source branch завершена

Ограниченная проверка registered Steam library и трёх файлов pinned community GameTracking mirror не установила technical-version→balance-patch correspondence. Client/server6969 и104 localization tokens7.41f в файле с122 разными patch labels не являются active selector.5 HTTP200,5 SHA/3 exact Git blob checks; primary installed client snapshot не получен. Ветка остановлена до materially new evidence, accepted patch proofs0. [Результат и граница вывода](S1_07_CLIENT_MAPPING_STOP.md), [manifest](evidence/s1-07-client-mapping-review.json).

## Valve IGCVersion_570 — активная техническая версия, S1-07

Проверка2026-11-01:4 backend GET/4 HTTP200, raw snapshots/SHA включены в репозиторий. GetClientVersion и GetServerVersion сообщили active_version6969; UpToDateCheck(app570,version0) — required_version37. Official API list подтвердил два IGC GET метода. Сохранённое наблюдение пригодно как technical-version fact, но буквенный patchLabel и связь6969→7.41f не доказаны; prospective patch proof не создан. Нельзя приравнять одноимённое поле active_version к reviewed balance-patch evidence. [Acceptance policy/ограничения](S1_07_ACTIVE_VERSION_SOURCE.md), [manifest](evidence/s1-07-active-version-source-review.json).

## BALLDONTLIE — проверка доступа 2026-11-01

По прямому запросу владельца проведён bounded read-only audit с локальным `BALLDONTLIE_API_TOKEN`: 3 GET, интервал не менее13с, timeout25с, без повторов/автопагинации. `GET /dota/v1/teams?search=GamerLegion` →200, одна команда с provider ID113. `GET /dota/v1/matches?dates[]=2026-11-02&per_page=25` и `/tournaments?per_page=5` →401 с body `Unauthorized`. Ключ принимается справочником, но доступ к матчам/турнирам не подтверждён. По документации401 означает неверный ключ **или** отсутствие доступа к endpoint; точный тариф аккаунта не установлен. Не считать401 пустым расписанием или отсутствием встречи.

Расписание GamerLegion—CyberHero, турнирные составы и завершённые карты через этот источник пока не проверены. Тарифная документация относит турниры/составы к ALL-STAR+, матчи/карты/статистику к GOAT. Следующий шаг: владелец проверяет доступ именно к Dota 2 в dashboard; после исправления повторить bounded audit выбранной встречи/пятёрок/исторических карт. Покупка/активация trial не выполнялась. [Документация и тарифы](https://dota2.balldontlie.io/#account-tiers), [ошибки](https://dota2.balldontlie.io/#error-codes), [manifest](evidence/balldontlie-access-audit.json).

Source IDs остаются отдельным namespace; nickname joins, DB import, training и изменение gates не выполнялись. Full local captures и одноразовый probe находятся в ignored `.tools/balldontlie-audit/`; manifest содержит только URL/время/status/SHA без credential/header. Это проверка доступа, не production client и не доказательство live coverage платных endpoints.

## OpenDota — основной источник

### S1-08: воспроизводимая диагностика патчей

Офлайн pnpm patch:diagnose принимает SHA-bound map audits v3, pinned raw constants и schema projection Valve list. Source code/coarse label/latest declared feed label/nullable verified patch показаны отдельно. На шести сохранённых live audits40 observations дали36 unique pro maps,4 duplicate; повторные отчёты побайтно совпали, новых HTTP0 и canonical assignments0. Native OpenDota dates без миллисекунд нормализуются, противоречивые timeline/коды не принимаются молча. [Контракт и происхождение inputs](S1_08_PATCH_DIAGNOSTICS_CLI.md), [manifest](evidence/s1-08-patch-diagnostics.json).

### S1-08: patch code60 — первичная проверка2026-11-01

Pinned odota/dotaconstants определяет60 как7.41; odota/core вычисляет индекс по start_time и датам, после последней записи возвращает60. Буквенные7.41a–f этим кодом не различаются; это не независимое измерение версии. Valve list/notes/Steam подтверждают наличие опубликованной7.41f; notes/news timestamps расходятся на42265с, точные release/coverage/knownAt не доказаны.14 GET/14 HTTP200 (7 GitHub +7 Valve),16 карт повторно дали60, canonical assignments0; DB writes0. [Pinned primary sources, timestamps и решение](S1_08_PATCH60_SOURCE_AUDIT.md), [SHA manifest](evidence/s1-08-patch60-source-audit.json). Использовать labels только в диагностике с provenance.

### S1-08: пересечение patch/as-of evidence с рабочим корпусом

Инвентаризация2026-11-01 без новых Dota HTTP:36 карт/6 source patch codes,27 точных ID/start совпадений с прежним40-map audit. Для20 исторических карт есть только nominal feed candidates7.29d/7.30d/7.32c/7.34d/7.37c; code60 у16 недавних карт остаётся без candidate (7 старых open-interval observations,9 вне того audit).5 archive proofs относятся только к announcement body7.34d, не к deployment/hero availability. Canonical registry пуст; strict pre/post0 eligible. [Матрица, источники и границы](S1_08_PATCH_CONTEXT_INVENTORY.md), [manifest](evidence/s1-08-patch-context-inventory.json). Следующий источник для проверки — определение code60 и официальные Valve metadata; старый архивный body повторно не искать.

### S1-08: BO2 — подтверждение формата 2026-11-01

Valve GetLeagueData для16935 сопоставляет series_type3 с node_type4 в24 однозначных группах, включая903379/903582; одна type3 запись без однозначного node остаётся вне подтверждённого сопоставления. Pinned SteamTracking protobuf dump определяет ELeagueNodeType.BEST_OF_TWO=4; зеркало не принадлежит Valve. Это разные enums: series_type4 остаётся unsupported. [URL, SHA, временные отметки и numeric IDs](evidence/s1-08-bo2-source.json), [контракт и первичные ссылки](S1_08_SERIES_PROVISION.md).

Policy v2 зарегистрировала последние2 серии; reimport прежних captured OpenDota maps без HTTP дал series coverage36/36 и28 групп. BO2 допускает1:1; winner/status/порядок/предшествующий счёт не выводятся. Текущие official metadata не превращаются в исторический knownAt, training/model gates закрыты. [Применение и проверки](evidence/s1-08-bo2-series.json). Следующие разделы фиксируют предыдущие состояния корпуса.

### S1-08: расширение исторической выборки 2026-11-01

Добавлены20 completed pro-карт: по5 равномерных временных рангов в лигах13256/14268/15728/16935. Это повтор прежней S0-08 sampling policy на свежих данных, без отбора по победителю/полноте. Лига2021 включает июнь/июль: не считать все её карты основным этапом TI. Перед импортом штатный `audit-prediction-sources.mjs --league ID --sample 5` выполнил28 HTTP200. Named client затем сохранил20 подробных ответов и2 каталога (22 HTTP200); все20 detail SHA совпали с audit. Бюджет максимум84 audit +66 capture attempts, реально50, ошибок0. Дополнительный download нужен потому, что league audit не сохраняет полный replay capture.

До apply проверены20 уникальных IDs/0 уже импортированных, positive league tier, completed outcome, schema/endpoints/SHA/clocks. Существующий IngestionService использовал только проверенные captured observations;20 новых карт,0 conflict, повтор20 duplicate/0 HTTP с неизменными inventory/revisions/counters. Существующие16 карт сохранены. Сейчас36 карт/6 лиг/7 UTC месяцев/6 source patch codes; outcome/heroes/teams36/36, canonical players17/36, series16/36.209/360 participant links разрешены;106 source accounts пока unknown. Ни nickname joins, ни backdating/series/identity proofs не выполнялись. Canonical patch и pre-start контекст неизвестны, strict pre/post preview36 candidates/0 eligible.

[Manifest/SHA/точные IDs](evidence/s1-08-expansion-manifest.json), [preview](evidence/s1-08-expansion-plan.json), [apply](evidence/s1-08-expansion-apply.json), [replay](evidence/s1-08-expansion-replay.json), [качество](evidence/s1-08-expansion-quality.json). Четыре полных audit reports связаны через manifest. Full raw capture и одноразовый orchestration helper остаются локально в ignored `.tools/s1-08-expansion-capture.json` / `.tools/s1-08-expand.mjs`; checkout без них не воспроизводит exact bytes. Helper вызывает существующие exported runtime/importer/quality boundaries; production CLI/API/SQL не изменены. `node --env-file-if-exists=.env .tools/s1-08-expand.mjs replay` возможен только с локальными plan/capture и новым именем выходного отчёта; текущие immutable файлы не перезаписывать. Новый network capture требует нового аудита/плана и повторного review.

Следующий checkpoint выполнен без новых HTTP:18 поддерживаемых source series зарегистрированы через `series:provision`; после reimport series coverage34/36, registry26. Две группы903379/903582 с `series_type=3` остаются unknown, decoder policy не расширялась. [Evidence](evidence/s1-08-historical-series.json).

Historical identity checkpoint завершён:83 из106 unknown IDs подтверждены двумя сохранёнными `/proPlayers`;23 отсутствующих в registry проверены отдельными `/players/{id}` (23 HTTP200 из max69 attempts). Existing reviewed-current-accounts/profile policies создали106 distinct canonical players/account proofs/aliases без nickname merge. Source-specific knownAt=fetchedAt сохранён; старые identities не переписаны. Reimport19 изменений/1 duplicate, повтор20 duplicate/0 HTTP; теперь165/165 source accounts,360/360 slots, complete players36/36. [Evidence](evidence/s1-08-historical-accounts.json). Следующий шаг — независимая проверка значения series enum3; broad corpus/temporal backtest/model gates открыты, strict eligible0.

- Base: `https://api.opendota.com/api`
- Документация: `https://docs.opendota.com/`, `https://opendota.apidocumentation.com/`
- Основные: `GET /teams`, `/teams/{id}`, `/teams/{id}/players`, `/teams/{id}/matches`, `/proMatches`, `/matches/{id}`, `/heroes`, `/proPlayers`.
- Старые API-документы публиковали **50 000 запросов/месяц и 60/мин**. На 2026-10-30 актуальный OpenAPI имеет версию 31.1.1; defaults upstream-кода содержат 60/мин без ключа и 3000/день, что не гарантирует deployed-конфигурацию. В live spike получены remaining-minute/day headers, remaining-month отсутствовал. Проверенные ссылки и условия — [S0-01](S0_01_PROVIDER_SPIKE.md). С S0-02 все live entry points используют shared PostgreSQL quota: defaults 45/мин, 2000/день, 45000/месяц, UTC reset, Retry-After/remaining headers. Дополнительно каждый CLI/job ограничивает число собственных попыток; restart не обнуляет общую квоту.
- `/players/{id}/matches`, `/players/{id}/heroes`, `/heroStats`, `/heroes/{id}/matchups` могут включать общие выборки: **не являются источником pro-only аналитики без соответствующего подтверждения**.

## Canonical import contract (checked against actual API responses at S0-01)

S0-01 реализует provider boundary и CLI, **не** canonical importer: `apps/api/src/providers/opendota/{schemas,client,spike}.ts`, `pnpm provider:spike`. Consumed fields проходят Zod без coercion строк в булевы/числа; ID преобразуются в десятичные строки только после проверки безопасного integer/decimal string. Нулевые team/series/account sentinel становятся `null` в typed projection; оригинальный UTF-8 body + SHA-256 сохраняются отдельно внутри observation и не попадают в stdout/отчёт. Неизвестные поля верхнего уровня исключены из projection; raw draft action order и дополнительные поля не удаляются из source observation.

Normalize OpenDota match object into:
`match_id`, `start_time` Unix seconds, `duration`, `radiant_win`, `radiant_team_id`, `dire_team_id`, `leagueid`, `players[]` (0..4,128..132), `picks_bans[]`, `radiant_score`, `dire_score`.

- `picks_bans` может отсутствовать; NULL и пустой массив — разные сигналы, указывать completeness.
- Аккаунт игрока может отсутствовать; хранить NULL, не создавать вымышленный account_id.
- Для proMatches принять факт pro-marking только из подтверждённого источника; не считать каждую detailed-map профессиональной.
- Убедиться на реальном матче, что `player_slot` и `picks_bans.team` маппятся правильно.
- Сырой ответ можно хранить как отдельный debug fixture **без персональных секретов** для повторяемого тестирования; очистить лишние поля.

## Rate limiting, retries и обновление

- Единая глобальная очередь для провайдера независимо от числа задач, максимум `OPENDOTA_RPM_BUDGET`, плюс месячный счётчик.
- Timeout, exponential backoff + jitter для 429/5xx/сетевых ошибок, уважать `Retry-After`. Не повторять бесконечно 4xx.
- Idempotent UPSERT по match_id, team OpenDota ID, player OpenDota ID; DB transaction на одну карту.
- Статусы: queued/partial/complete/unavailable. Запросы из браузера к OpenDota запрещены.
- Связь с источником и момент `synced_at` сохраняются, при stale-данных честная отметка.

## Остальные источники

- PandaScore: owner-selected source для расписания и expected tournament rosters; основной источник фактических карт/статистики остаётся OpenDota. `schedule:audit` реализует ручной bounded spike с приватным Bearer token. Живые20 upcoming rows и турнир22231/8 teams/5+5 нужных игроков проверены2026-11-01. PandaScore match/player/team IDs — отдельный namespace; canonical mapping не создаётся по никам. Заявки не гарантируют map attendance. S1-10 добавляет защищённый API/UI, PostgreSQL cache5мин и общую runtime quota900/час. Обновление ручное; автоматических jobs пока нет. [S1-10](S1_10_UPCOMING_UI.md). [S1-09](S1_09_UPCOMING_SOURCE.md).

- `dotaconstants` для справочников героев и патчей; сохранять версию набора.
- STRATZ: необязательный адаптер, выключен по умолчанию; возможные ограничения API/договора отдельно проверить.
- Dotabuff: **не парсить** и не обходить защиту сайта в MVP; допустим только как продуктовый референс.

## Patch metadata & change detection — обязательно

- Синхронизировать справочник patch ID/label и UTC release times из dotaconstants/OpenDota, сверять релизы и важные изменения с **официальными** новостями/patch notes Valve (`https://www.dota2.com/patches/`, `https://www.dota2.com/news`).
- Учитывать `7.41` и `7.41a` как **разные** патчи; severity по одному только номеру — гипотеза, не факт. Изменения отдельного героя фиксировать только с подтверждённой ссылкой; отсутствие строки ≠ отсутствие изменений.
- Для матчей на временной границе патча сохранять неизвестное значение, если нельзя доказать фактическую игровую версию. Иметь audit coverage таких матчей.
- При новом патче помечать derived features stale, обновлять registry и предупреждать об отсутствии репрезентативных pro-данных; prediction engine должен работать по договору `docs/PATCH_AWARE_ANALYTICS.md`.

S1-07 live primary audit: официальный `/datafeed/patchnoteslist` и `/datafeed/patchnotes` не согласованы по времени с Steam app570 announcements для7.34c/d/e. **Не считать patch_timestamp или news.date verified effective release.** `pnpm patch:sources` сохраняет bounded projection/SHA, не принимает severity/availability/knownAt автоматически; нет NLP или DB writes. [Факты и ограничения](S1_07_SOURCE_EVIDENCE.md).

## S0-01: обязательный API spike

Проверить несколько реальных pro матчей (включая неполный), отобразить в `docs/PROGRESS.md` реальные поля, их nullability, достаточность данных для статистики и ingestion strategy, оценить бюджет запросов и пригодность patch metadata. Только после этого писать массовый importer. Никаких придуманных данных.

## Roster reliability

По официальной документации OpenDota, `GET /teams/{team_id}/players` даёт исторических игроков и `is_current_team_member`, но **не подтверждает реальную пятёрку будущего матча**. Для сыгранности и actual map lineups нужна нормализованная детальная карта `/matches/{match_id}` и 5 валидных известных IDs каждой стороны. `GET /players/{account_id}/matches` сам по себе может содержать не-pro игры. Никнеймы и team tags не являются персональными первичными ключами. Reference: https://docs.opendota.com/ .

В S0-01 реально проверен также `GET /players/{account_id}`: profile — идентификатор источника, не pro-only статистика и не verified canonical merge. Значение membership flag может быть `null`; клиент различает true/false/unknown и не назначает роли/пятёрку. `proMatches` сохраняется как discovery evidence; adapter не выставляет `is_pro=true` и не подтверждает league/tier без отдельной политики.

## v8 Prediction data feasibility

Read [PREDICTION_DATA_SPEC.md](PREDICTION_DATA_SPEC.md); before training run `pnpm provider:audit --sample 20 --out reports/opendota-coverage.json` with network, configured DB and migration 007. Offline `--fixture` remains available directly via Node. This audit measures source fields but **cannot** prove historical pre-start roster knowledge.

## S0-02: текущий canonical importer

Provider client/schema теперь находятся в `packages/ingestion/src/opendota`; старые API exports совместимы. `IngestionService` сохраняет immutable receipt перед catalog lookup, минимальную source projection + исходный body SHA, отдельный raw draft и field observations. Полный body/chat/profile не сохраняются. Typed repositories используют `@dota/db`/Kysely, очередь — `apps/worker`/pg-boss.

Профессиональность подтверждается отдельной политикой по `/leagues`: ровно одно совпадение ID, tier `professional`/`premium`; `amateur`/`excluded` false, прочее null. Outcome требует завершения карты. Справочники и политика версионированы; это не historic known-as-of. Player histories объединяются только существующими verified account links, source account хранится отдельно. Missing team/series не уничтожают valid final heroes, patch/roles/first pick остаются unknown без доказательства.

Конфликт известных фактов сохраняет старое canonical значение и новую source revision; карта получает conflict и `is_pro=null`. Raw 0/11/12 picks не обрезаются, `draft_order_valid=null` до historical mode/patch rules. [Отчёт S0-02](S0_02_INGESTION.md) содержит live повтор карты, проверки и CLI. Одна импортированная карта не закрывает исторические S0-08/09 или model gates.

## S0-08 — bounded source coverage

2026-10-31 выполнены 20 recent и 20 исторических карт TI-лиг 2021–2024 через --league. Клиент использует typed /leagues/{id}/matches, те же quota/timeout/retry ограничения; requestStats считает все HTTP attempts, включая recovered 429/5xx. Audit schema 3 публикует observability, source hashes и отдельную coverage для confirmed-pro subset; historic known-at остаётся неоценённым. [Evidence и ограничения](S0_08_SOURCE_AUDIT.md).


## 2026-11-04 — доступность состава Team Spirit Academy

Локальный поиск команды/игрока и карточка организации читают только существующий каталог и импортированные pro-карты. Они не выполняют поиск текущего состава у провайдера. Ожидаемые заявки в расписании приходят из PandaScore /tournaments/:id/rosters; первый явный выбор встречи теперь загружает отсутствующую configured заявку через existing owner/CSRF endpoint. Готовые/устаревшие снимки и ошибки не вызывают автоматический polling; ручной refresh и shared quota действуют.

В живой проверке OpenDota9948367=Team Spirit Academy, Panda137540=Spirit Academy/tournament22347; это разные пространства ID. Academy отсутствовала в локальном каталоге, её текущие5 OpenDota accounts тоже. Panda возвращает Kiseki/aidar/KAE/86/sailyn; OpenDota current-member flags/registry включают kyford. Membership metadata — предложение для текущего выбора, не фактический состав будущей карты, не verified role и не основание связывать Steam/Panda по имени. API-заявка сама по себе не создаёт canonical игроков и не объединяет историю.

[D2PT Academy](https://dota2protracker.com/teams/team-spirit-academy-9948367) описывает roster statistics из собственной истории в выбранном scope. Cached web page доступна, direct live HTTP403; полный свежий состав D2PT не подтверждён, ограничение не обходилось. Новый D2PT scraper не реализован. [Фактические запросы, часы и сохранность](evidence/s2-01-team-roster-loading.json).


## 2026-11-04 — аудит запросов и надёжности

[Evidence:9 findings, actual counters, source hashes and limits](evidence/s1-09-api-usage-reliability-audit.json). Production не менялся, внешних data API запросов с ключами0. Подтверждены отдельные кэши одного Panda roster endpoint (cold2/fresh repeat0) и повторные reference/detail reads перед DB dedup. Batch history10 уже делает13 provider methods, а не33: importer внутри batch использует память. Не пропускать известные карты навсегда — corrections/partial maps требуют управляемого нового source snapshot.

Real target preview допускает источник возрастом268.41мин без max-age predicate. UI stale warning не заменяет guard новых real forecasts; независимые model/actual-start/lifecycle gates сохраняются. Предлагается versioned freshness policy + один bounded shared refresh вне SQL transaction, без изменения старых snapshots/exact retries. Старое расписание остаётся доступным для чтения.

[Panda FAQ](https://developers.pandascore.co/docs/frequently-asked-questions) определяет tournament rosters как expected. Current OpenDota member flags, STRATZ current position и latest actual map нельзя смешивать в один подтверждённый текущий состав. Для catalogue нужны verified numeric IDs; имена/равные provider IDs не identity proof. [Panda pagination](https://developers.pandascore.co/docs/pagination) поддерживает до100/page и navigation headers; current adapter ограничен20. Для нужных турниров полезны targeted tournament matches из [официального guide](https://developers.pandascore.co/docs/getting-started), после bounded coverage audit и versioned adapter.

Production quotas/leases/retries есть, но счётчики хранят last claimed time bucket, не полный журнал запросов или billing. Ручной audit-upcoming CLI имеет per-run limit, но не общий PG budget. GET аналитики и polling истории читают свой backend; сами не расходуют upstream quota. Очередь не означает импорт: Aurora run ожидает attempt0. Новые источники не устраняют разрыв catalogue/worker/shared-cache; подходящие существующие OpenDota profile/catalogue tools и optional targeted STRATZ стоит использовать адресно.


## 2026-11-04 — Cybersport current/former roster semantics (Yangon/MOMO)

[Captured source/state/getter checks](evidence/s1-09-yangon-momo-roster-review.json). [Public UI code](https://www.cybersport.ru/_nuxt/b4afe3b.js) partitions teamPlayers by truthiness of attributes.till, not by a fresh inference from matches. MOMO has closed intervals2026-08-27→09-12 and2026-10-15→10-16; the [team page](https://www.cybersport.ru/teams/dota-2/yangon-galacticos) therefore puts him under former. No open MOMO interval in captured state. Who/how the backend updates those intervals is unknown; do not assert manual newsroom curation or automatic match-derived departure without evidence.

Our existing Panda22247 roster has6 players including MOMO and LuN; an expected tournament registration is a different assertion from a website membership interval. Keep intervals/source clocks, current expected choice and actual pro-map five separate. No automatic exclusion or nickname/cross-provider ID join. Cybersport player10011884, Panda52777 and Steam identities are distinct namespaces. Source conflict is reviewable metadata, not a verified transfer fact or an Elo penalty.

## Проверка временной границы post-draft — 14 ноября 2026

Ограниченный [аудит часов](S3_04_GAMEPLAY_BOUNDARY_EVIDENCE.md):3 GET OpenDota +1 GraphQL STRATZ, все200, без retries; канонические данные не менялись. На3/3 ранее проверенных pro-картах есть установки вардов при отрицательном игровом времени, pre_game_duration90 и pause records; draft_timings пусты. Совпадение start/duration и равенство end−start−duration0 не удостоверяют UTC первой возможности управлять героями. Verified gameplay start/draft end0; никакая фиксированная поправка90 секунд не назначена. Collector, source/code SHA и offline replay сохранены; условие временной пригодности для строгого prospective cohort не выполнено; V1 не меняется.

## PandaScore: результат первой карты — 16 ноября 2026

[Аудит журнала](S3_07_RESULT_AVAILABILITY_TABLE.md):9 GET /matches/{id}, все успешны;7 finished с явным games.position=1/winner.id/временами,2 not_started с nullable winner.id. Winner серии не используется. Это текущая сверка источника, не канонический OpenDota outcome или training label. Общая квота/таймаут/Retry-After, кэш5мин и dedupe включены. Нет гарантии заполнения полей для каждой будущей встречи; неизвестное остаётся неизвестным.
