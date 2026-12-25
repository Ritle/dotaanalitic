# Personal VPS deployment / emergency runbook

## Установка состава по аккаунтам карт

Срез S2-01 / account-five установлен на VPS 25 декабря, после резервного копирования.
Миграция 116 и права двух операторов проверены; API/web ПК1 запущены.
Установка клиента ПК2 и реальная приёмка с двух ПК остаются открытыми.
Итоговая репетиция операторского подключения: [отчёт](evidence/account-five-operator-transport-final-20261225.json).
Контракт и ограничения: [состав по аккаунтам карт](AUTOMATIC_UPCOMING_PREPARATION.md#состав-по-аккаунтам-карт).

1. Сверить текущую схему и резервную копию. Перед установкой глава журнала была
   115_preparation_stage_check.sql, SHA c389592458c5c8e73f64ad884e1210b89f7b0af1540f472edfb02649f590bc46.
   Четыре отдельные исследовательские миграции DL31 (079/081/082/083) там отсутствуют;
   не запускать весь локальный каталог миграций ради этого выпуска. Использовать
   [адресный установщик](../tools/preparation/vps/install-account-five.sql) вместе
   с неизменённой 116_account_five_selections.sql. Он проверяет родительский SHA,
   владельца схемы, непривилегированные роли операторов и выполняет DDL/ledger/grants
   в одной транзакции. Повтор установки проверен, прежние записи не меняются.
2. Проверить SELECT и INSERT для фактически используемых подключений ПК1 и ПК2.
   Нужны USAGE на preparation_authority, SELECT и INSERT только столбцов
   tournament_id, provider_team_id, revision, request_id, request, selection.
   writer и recorded_at заполняются сервером; оператору нельзя задавать их самому.
   UPDATE, DELETE, TRUNCATE и выдача PUBLIC не нужны. Не выдавать права сборщику
   для автоматического выбора пятёрки: этот выпуск сохраняет решение владельца.
3. Из двух подключений проверить чтение одной версии, конкурирующий expectedRevision,
   повтор requestId и отказ при недоступном authority. Старый operations sync не
   должен переносить новую таблицу обратно из локальных копий.
4. Обновить API/web обоих ПК вместе. Для решений владельца используется
   RESEARCH_DATABASE_URL оператора (dota_registry_pc1 / dota_registry_pc2):
   withOperations переводит подключение с dota_registry на dota_operations_stage,
   при наличии LINEUP_SYNC_SSH_DIR открывает закреплённый SSH-туннель.
   PANDASCORE_SHARED_DATABASE_URL остаётся для расписания: его служебной роли
   нельзя выдавать запись составов. Отсутствие операторского URL или прав даёт 503,
   без записи в локальную копию и без подмены подключения.
5. Проверить через браузер сохранение актуальной пятёрки, роли, повторное открытие
   на другом операторе и применение к матчу. Готовность истории и модели остаётся
   отдельной проверкой. При откате кода новые записи сохранять, не удалять таблицу.

Проверяемый пакет содержит только install-account-five.sql, исходную migration 116
и SHA256SUMS. Перед запуском сверить SHA256SUMS и утверждённые SHA из отчёта. Путь
в `\ir` установщика относительный: оба SQL должны лежать рядом. Сначала новая
резервная копия и проверка прав/главы ledger; затем из каталога пакета администратор
выполняет `runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d dota_operations_stage -f install-account-five.sql`.
Установка выполнена 25 декабря в 01:48:25 МСК. Пакет находится в
`/opt/dota-preparation/account-five-20261225`. Резервная копия до установки:
`/var/backups/dota-account-five-kkwtYU1i/before-116.dump` (0600, 6 211 352 байта),
SHA-256 `10ad9c6e5133e7787d71acc518e74d3d008bd914bcb28923162ddb13898e8a8c`.
Список архива проверен pg_restore --list; содержимое БД не скачивалось.
Не повторять полную миграцию локального каталога при подключении ПК2.

Повторить репетицию можно после сборки API/DB:

```powershell
node tools/preparation/vps/rehearse-account-five.mjs ../dotaanalitic/.tools/pgsql/bin .tools/account-five-schema-20261225 .tools/account-five-rehearsal-new.json
```

Аргументы: PostgreSQL 16 bin, приватная папка снимка, новый файл отчёта. Снимок
содержит только `pg_dump --schema-only --format=custom` в schema.dump и metadata.json
формата account-five-schema-snapshot-v1: database/version/capturedAt, роли и их
членство, ledger миграций и SHA schema.dump. Пароли и строки приложения не нужны.
Снимок схемы остаётся в игнорируемом каталоге ПК1; код/отчёт не делают его доступным
ПК2. Тест создаёт новый кластер, восстанавливает владельцев/ACL, использует отдельные
временные логины и синтетические записи, затем останавливает и удаляет свой кластер.
Переданный DATABASE_URL не используется. Вывод отчёта не содержит адресов подключения.
Это проверка структуры и прав, а не восстановление реальных составов или Linux rollout.

## История никнеймов ПК1

На ПК1 отправка включена 24 декабря 2026 года по разрешению владельца.
Настройка находится в локальном файле окружения, который загружается
при старте API. В репозитории значение по умолчанию остаётся выключенным.
После запуска API сверяет историю вместе с каталогом. При неизменной версии
данных успешная сверка повторяется примерно через 15 минут. При выключенном
ПК1 история остаётся на VPS. Передача возобновляется при запуске API ПК1.

1. После установки приёмника подтверждений каталога проверить репетицию
   на двух временных базах по инструкции ниже. Для поля aliases ожидается
   повтор с checked=129, delivered=0 и deferred=0.
2. При наличии резервной копии и согласованном выпуске выполнить через
   psql с ON_ERROR_STOP файл `tools/preparation/install-alias-sync.sql` в
   `dota_operations_stage`. Приёмник установлен 24 декабря. Право вызова
   есть у dota_registry_pc1. У ПК2 и PUBLIC его нет.
3. Отправка по умолчанию выключена. Только после согласия на передачу
   задать на ПК1 `LINEUP_SYNC_ALIASES=true` и перезапустить API. Передаются
   Steam32, локальный ID игрока, ник, источник, ссылка на подтверждение,
   времена события, получения и известности, SHA-256. Отбор ограничен
   проверенными основными аккаунтами без отклонений и конфликтов.
4. Проверить поле evidence.aliases в журнале синхронизации, затем повтор.
   Сервер принимает до 128 записей за запрос. При расхождении ID запись
   остаётся в deferred. Для остановки отключить флаг и перезапустить API.
   Ошибка этого канала не должна блокировать передачу составов.
5. Оригинальные даты и доказательства сохраняются в
   `operations_sync.alias_receipts`. В поисковую историю VPS ник попадает
   с временем приёма и без локального evidence_sha256. Он исключён из
   исторической выборки aliasesAsOf. Проверить, что число записей
   pc1-catalogue-alias-v1 совпадает с числом квитанций и повтор дал
   delivered=0. Передача не создаёт привязок PandaScore и не меняет роли.

## Приём подтверждений каталога с ПК1

1. Собрать монорепозиторий и выполнить `node tools/preparation/vps/pack.mjs`.
   Запустить `node tools/preparation/vps/rehearse-stage-check-release.mjs <pg16-bin>`.
   Команда создаёт собственный локальный кластер с синтетическими данными.
   Проверить завершение с кодом 0, поле `catalogue` со значением `verified`
   и сводку `bulk`. Рабочий DATABASE_URL для этой команды не нужен.
2. Перед согласованным выпуском проверить резервную копию и состав
   изменений `tools/preparation/install-evidence-sync.sql`. Скрипт выполняется
   администратором в `dota_operations_stage` через psql с ключами
   `-X -v ON_ERROR_STOP=1 -f`. Он обновляет функции синхронизации в одной
   транзакции. Проверить EXECUTE на `operations_sync.receive_catalogue_evidence(jsonb)`
   для dota_registry_pc1 и отсутствие доступа для dota_registry_pc2.
   Права на запись в таблицы и доступ к картам службе не требуются.
3. Перезапустить собранный API ПК1 с настроенной синхронизацией.
   У прежнего сервера отправка каталога пропускается с `receiver_unavailable`.
   Сверить поле `evidence.catalogue` события `lineup_sync_verified` и предупреждения
   `lineup_catalogue_sync_incomplete`. Счётчики checked, delivered, deferred
   относятся к записям. При расхождении ID проверить карточки обеих баз.
   Повтор без новых подтверждений должен дать delivered=0 и deferred=0.
   Готовность заявок и число отсутствующих связей проверить отдельно после
   нового цикла подготовки. Для остановки новой передачи отозвать EXECUTE
   на функцию каталога у dota_registry_pc1. Сохранённые факты не удалять.

### Выпуск каталога 24 декабря 2026 года

Установлен SQL из `68375e6e` 24 декабря в 00:07:20 МСК. Миграция 115
сохранена. Перед установкой сверены тела трёх прежних функций. Проверка
нового приёмника внутри транзакции подтвердила EXECUTE для ПК1 и его
отсутствие для ПК2. Прямой INSERT для роли ПК1 остался закрыт.

Закрытая копия до выпуска на том же сервере
`/root/operations-before-catalogue-20261224-GCfA4z8D.dump`, режим 0600,
5 703 494 байта. SHA-256
`b59bef60b6f488e62236660b1c850a7bca96b89b25218893206c5661c7e290fd`.
Проверены оглавление и полное чтение архива через pg_restore. Отдельная
БД из этого архива не поднималась.

Список из 489 отсортированных SHA-256 подтверждений, разделённых LF
без завершающего перевода строки, имеет SHA-256
`c147510e2739f518299961340e9be8a9094fbd3ebb6ab3a16300efef9da1c480`.
Сравнивать только с этой партией. Штатный API берёт актуальный каталог
при старте, изменении ревизии и периодическом повторе. Для повторной
проверки через API использовать событие `lineup_sync_verified` и отдельно
проверять `evidence.catalogue.state`. Значение `synced` относится к доставке.
Текущий результат обработки команд можно получить командой
`node --env-file=../dotaanalitic/.env tools/preparation/vps/status.mjs`
из рабочего дерева ПК1. При оценке выпуска сравнивать checkedAt с
последней квитанцией пакета 2026-12-23T21:07:46.667300Z.

## Установка проверки версии заявки

Сначала соберите проект и выполните `node tools/preparation/vps/pack.mjs`.
В `.tools/preparation-release` проверьте `SHA256SUMS`. Службе требуется
миграция 115. Перед обновлением сохраните резервную копию базы. Проверьте
процедуру на закрытой копии с именем `prep_trial_` и 16 строчными
шестнадцатеричными знаками. Установщик ожидает версию 114.

Для локальной проверки после сборки и упаковки укажите каталог программ
PostgreSQL 16. Запускайте под обычным пользователем из корня проекта.

```sh
node tools/preparation/vps/rehearse-stage-check-release.mjs /usr/lib/postgresql/16/bin
```

Скрипт создаёт одноразовый кластер в `.tools` на случайном порту
127.0.0.1, применяет миграции до 114 и создаёт две копии с синтетической
заявкой. На приёмнике он применяет SQL из пакета, проверяет отказ
повторной установки и вызывает код обработчика из проекта. После проверки
останавливает и удаляет свой кластер. Это локальная проверка логики
с заданными правами. Права реальных служб и свежую заявку проверяйте
[на закрытых копиях](#проверка-доставки-подтверждений-между-копиями).

Из каталога пакета на Linux от имени postgres подставьте имя копии в
`TARGET`. Для рабочей базы `dota_operations_stage` используйте тот же
порядок только при согласованном выпуске.

```sh
sha256sum -c SHA256SUMS &&
psql -X -d "${TARGET:?}" -v checksum="$(sha256sum 115_preparation_stage_check.sql | cut -d' ' -f1)" -f install-stage-check.sql
```

Установщик добавляет два необязательных поля в `worker_results` без
дополнительных прав. Затем обновите `worker.mjs` и проверьте штатный
проход службы. До получения новой квитанции старые результаты не
подтверждают готовность конкретного сохранения. Сверьте результат
с [контрактом](API_CONTRACTS.md#s2-01--передача-решения-по-заявке).
При откате службы оставьте миграцию на месте. Для квитанций старого
обработчика совпадение версии не предполагается.

Рабочий выпуск от 23 декабря 2026 года проверен на
[заявке №1038](AUTOMATIC_UPCOMING_PREPARATION.md#рабочая-проверка-kalmychata).
Каталоги под `/opt/dota-preparation` для сверки при откате

- Текущий `a866fe0da03f5464b5732bb6f1a9c86347b4bdb32e48647edc91e3cdccef45d8`
- Предыдущий `1683596be683a17d066c7d6a77f1489ef8fcef70ad3984b119e11b2f73eef518`

Файлы systemd не менялись. В текущем каталоге есть `stage-accounts.sql`,
его права при этом выпуске не выдавались. При следующей проверке
сверять фактические права роли `dota-preparation` в БД.

## Очередь проверки Steam

Выпуск от 23 декабря 2026 года в /opt/dota-steam-aliases/current.
После сборки проекта выполните `node tools/preparation/vps/steam-aliases/pack.mjs`.
Архив содержит collect.mjs, install.sql, progress.sql, priority.sql, два файла systemd и SHA256SUMS
из .tools/steam-aliases-release. Перед установкой проверьте контрольные
суммы, владельца root и отсутствие прав записи у службы. Подготовьте закрытый
дамп PostgreSQL. Восстановите его в отдельную базу prep_trial_ с 16 строчными
шестнадцатеричными знаками и ограничьте CONNECT. Для первой установки
примените install.sql, progress.sql и priority.sql от postgres в этом порядке.
При обновлении с 34e46a3b нужен только priority.sql. Нужны представления турнирных карт,
recent_leagues, подготовки и связей аккаунтов. Проверьте копию из каталога
выпуска без обращения к Steam.

```sh
runuser -u dota-history-fill -- /opt/dota-dl30-runtime/bin/node collect.mjs "$trial" --preview
```

Для первого ввода примените тот же SQL в dota_operations_stage, установите
ссылку current и обе единицы systemd из проверенного пакета. Выполните
daemon-reload, один запуск службы и проверьте результат перед включением
таймера. Путь поиска PostgreSQL у процесса ограничен steam_aliases.
Оператору выдан SELECT на available и progress. В самой службе нет команд записи
подтверждений. Таймер карт работает отдельно.

```sh
set -eu
cd /opt/dota-steam-aliases/current
test "$(pwd -P)" = /opt/dota-steam-aliases/bb88bdffeb9642e9e7b3fd5de49157409815ee6323d5c3be21c0012e5fea2b39
echo 'a54bc627a964cb44b985e4aea5cd2d179a163d80e9782dab03d35d4acfe8b3fc  SHA256SUMS' | sha256sum --strict -c -
sha256sum --strict -c SHA256SUMS
systemctl is-active dota-steam-aliases.timer
systemctl show -p Result dota-steam-aliases.service
journalctl -u dota-steam-aliases.service -n 16 --no-pager -o cat
runuser -u postgres -- psql -X -d dota_operations_stage -c 'SELECT day_used,month_used,blocked_until FROM steam_aliases.provider_quotas'
runuser -u postgres -- psql -X -d dota_operations_stage -c 'SELECT state,count(DISTINCT account_id),bool_and(fresh) FROM steam_aliases.progress GROUP BY state'
```

Выпуск bb88bdff использует представление steam_aliases.schedule. При
проверке копии scheduled обозначает число готовых к запросу ID с известным
стартом. В журнале успешной проверки priority показывает группу выбранного ID.
Резервная копия до установки находится в /root/dota-steam-aliases-before-bb88bdffeb9642e9/operations.dump,
SHA-256 `1526ec0ec14a6c51279e28a8da9ab5a06f9257b0aa3f0659e3c9b7212d2de2ed`.
Для возврата на 34e46a3b остановите таймер, дождитесь окончания работы
службы, проверьте выпуск по пути из previous в каталоге копии и его
SHA256SUMS, атомарно верните ссылку current и запустите таймер.
Предыдущая версия не использует новое представление.

Для обновления 34e46a3b подтверждены восстановление копии и права ролей.
Служба и расписание systemd не изменялись. Закрытая копия до обновления
лежит в /root/dota-steam-aliases-before-34e46a3bebbdf8b6/operations.dump,
SHA-256 `57bb9bf73ae9e74d9a2c8e811acbbadcfe190b9aa7b64c1109ee6c8d9d2a411d`.
Для возврата на a0c2d8e4 остановите таймер, дождитесь завершения службы,
сверьте каталог из файла previous в том же каталоге резервной копии и его
SHA256SUMS. Переименуйте представление steam_aliases.progress в
progress_disabled, верните current на предыдущий выпуск и запустите
таймер. Дополнительные поля таблицы совместимы со старым сборщиком.
При возврате на 34e46a3b верните исходное имя представления после
первого успешного цикла нового сборщика.

Поле due показывает доступные сейчас задания. Отложенные повторы туда
не входят. Статус limited означает паузу по квоте, retry — повтор для ID,
checked — успешный ответ, в том числе без совпадений. Для отключения
выполните `systemctl disable --now dota-steam-aliases.timer` и дождитесь
завершения текущего запроса. Для возврата к локальной проверке после
остановки переименуйте схему steam_aliases в steam_aliases_disabled
от postgres в базе dota_operations_stage. Сохраните кэш и квоту для возврата.
Перед повторным включением верните исходное имя схемы.
Дамп до установки хранится в /root/dota-steam-aliases-before-a0c2d8e4370796c7/operations.dump
с правами 0600, SHA-256 `256e7d21cede0767327cd04736bb74891d9e46c9e05f97b295774e2280cc1aa1`.
Пробное восстановление выполнено. Для остановки очереди восстановление
всей базы не требуется.

## Проверка автономной подготовки за период

Используйте [отчёт за период](../tools/preparation/vps/acceptance-window.sql)
из корня проекта через подключение с правами чтения служебных таблиц.
Для сверки с журналом команды ниже рассчитаны на Bash на VPS с доступом
к `psql` и `journalctl`. Если рабочей копии на VPS нет, достаточно передать
текст SQL на стандартный ввод `psql` через штатное SSH-подключение.
Повышать права клиентов или перезапускать службу не нужно.

Сначала установите по каждому рабочему месту границы выключения. В Windows
сверьте события завершения и запуска системы с фактическим отключением.
Сон, отсутствие активности браузера или перерыв в синхронизации отдельно
не подтверждают выключение. Используйте общую часть интервалов с запасом
на расхождение часов. Если границы неизвестны, отчёт показывает только работу
сервера. Ниже пример первого рабочего замера, оба времени указаны в UTC.

```bash
set -euo pipefail
start=2026-12-21T17:16:33Z
end=2026-12-21T21:47:30Z
PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=15000 -c timezone=UTC -c preparation.window_from=$start -c preparation.window_until=$end" \
  psql -X -qAt -v ON_ERROR_STOP=1 -d dota_operations_stage -f tools/preparation/vps/acceptance-window.sql

from=$(date -u -d "$start" +%s)
until_sec=$(date -u -d "$end" +%s)
journalctl -u dota-preparation.service --since "@$from" --until "@$until_sec" -o json --no-pager |
  python3 -c '
import collections, json, sys
lo, hi = (int(t)*1000000 for t in sys.argv[1:])
counts = collections.Counter()
for line in sys.stdin:
    event = json.loads(line)
    if not lo <= int(event["__REALTIME_TIMESTAMP"]) < hi:
        continue
    message = event.get("MESSAGE", "")
    if not message.startswith("{"):
        continue
    row = json.loads(message)
    if "status" not in row:
        continue
    counts[row["status"]] += 1
    if row["status"] == "completed":
        if not (0 <= row["saved"] <= row["ready"] and
                row["teams"] == row["ready"] + row["review"] + row["unavailable"]):
            raise SystemExit("inconsistent worker result")
        for key in ("teams", "ready", "review", "unavailable", "saved"):
            counts[key] += row[key]
        counts["reused"] += row["ready"] - row["saved"]
print(json.dumps(counts))' "$from" "$until_sec"
```

Для совместной сверки задавайте целые секунды. Начало включено, конец исключён.
SQL проверяет время получения и записи заявки. `directReceipts` и
`sharedReceipts` разделяют обращения к PandaScore и использование серверного
источника. `emptyReceipts` входит в их сумму. Поля `firstDecisions` и `revisions`
считают только новые записи с подтверждением от сборщика. Их сумму сопоставьте
с `saved`. Готовность без новой записи отражается в `reused`. Значения
`retained*` вычисляются по оставшимся последним проверкам, поэтому при повторе
запроса они могут уменьшиться. На границах периода сверяйте время ответа,
записи решения и завершения прохода. При пробелах в журнале счётчики повторов
неполны. Учитывайте `idle`, `failed` и `awaiting_rosters` отдельно.

Поле `powerState` всегда равно `not_verified`. Для приёмки отдельно подтвердите
состояние обоих ПК и после входа проверьте ту же редакцию пятёрки и ролей.
Сохраняйте в отчёте только общие итоги и период. Не отправляйте системные
журналы или данные учётных записей в Git.

## Общий кэш запросов 114

После решения владельца установите [миграцию 114](../packages/db/migrations/114_preparation_request_cache.sql)
на VPS с версией 113. Поместите её и [установщик](../tools/preparation/vps/install-request-cache.sql)
с переводами строк LF в один каталог, доступный на чтение пользователю
`postgres`. Из этого каталога выполните команды.

```bash
set -euo pipefail
sha256sum -c - <<'SUMS'
16eca4bb9e7ccaaa7849c2d6630f367dedbf40055bfbb37e98b6c4dc2fc70047  114_preparation_request_cache.sql
4d425fd12d230bf530b412497dcaba98dad07c54691cc86b164bbf18cab9c2b0  install-request-cache.sql
SUMS
checksum=$(sha256sum 114_preparation_request_cache.sql | cut -d' ' -f1)
sudo -u postgres psql -X -v ON_ERROR_STOP=1 -v checksum="$checksum" -d dota_operations_stage -f install-request-cache.sql
```

Установщик проверяет предыдущую версию и выдаёт только `dota_operations_sync`
чтение `current_requests` и вызов `cache_request(text,text)`. У ролей реестра
остаётся чтение снимков 113. Доступ к таблице кэша всем трём ролям закрыт.
На ПК с обновлёнными пакетами БД и API проверьте один этап без свежего снимка
сборщика при пустом локальном кэше. Запросите обновление сначала на ПК1,
затем на ПК2 в пределах пяти минут. Сравните `fetchedAt`, `expiresAt` и хеш
ответа. Сверьте расход квоты с учётом параллельных обращений сборщика.
При проблеме верните предыдущий API версии 113. Таблицу и миграцию сохраните.

Если квота уменьшилась, а новая заявка отсутствует, сверьте часы ПК с
`SELECT clock_timestamp()` через подключение API. Сравните результат со
временем ПК до запроса и после ответа. Для `23514` на `request_cache_check`
проверьте исходную метку `fetchedAt`. Опережение часов ПК до пяти секунд
исправленный клиент обрабатывает ожиданием внутри блокировки по ключу.
При большем расхождении проверьте синхронизацию часов. Повторять запрос
до устранения причины не стоит, поскольку каждый вызов расходует квоту.
Срок свежести и ограничения таблицы менять не требуется.

## Общие снимки расписания и заявок

Для S2-01 подготовлены [113_preparation_snapshots.sql](../packages/db/migrations/113_preparation_snapshots.sql)
и [install-snapshots.sql](../tools/preparation/vps/install-snapshots.sql). Установка
проводится один раз на VPS с миграцией 112 после решения владельца. Скопируйте
два файла в один каталог с исходными именами и переводами строк LF.
В этом каталоге выполните от администратора VPS следующие команды.

```bash
set -euo pipefail
sha256sum -c - <<'SUMS'
515f1b89804ef771bd5d79c901b0f0ddc2dc645e7993ddb6e4b2d11074fc68c0  113_preparation_snapshots.sql
69f419d3dccfac07593fdbae8c6d02f5153b34f68014d9dbf8de6da1c6bd4507  install-snapshots.sql
SUMS
checksum=$(sha256sum 113_preparation_snapshots.sql | cut -d' ' -f1)
sudo -u postgres psql -X -v ON_ERROR_STOP=1 -v checksum="$checksum" -d dota_operations_stage -f install-snapshots.sql
```

Файлы должны быть доступны на чтение пользователю `postgres`. Установщик сверяет
базу и предыдущую миграцию, одной транзакцией создаёт представление, регистрирует
миграцию и проверяет права `dota_operations_sync`, `dota_registry_pc1` и
`dota_registry_pc2`. Установка не меняет службы и частоту обхода. Установка
через обычный локальный мигратор не выдаёт права ролям VPS.

На обоих ПК используйте обновлённые пакеты БД и API. Проверьте через штатное
подключение `PANDASCORE_SHARED_DATABASE_URL` без вывода строки подключения.

```sql
SELECT cache_key, fetched_at, recorded_at
FROM preparation_authority.current_snapshots ORDER BY cache_key;
```

Пустой результат возможен между обходами. Для проверки выберите страницу
и этап из выборки со свежими данными. Обновите их в обоих клиентах с пустым
или истёкшим кэшем. Сверьте исходные `source.fetchedAt`, `source.payloadSha256`
и `expiresAt` на обоих ПК. При совпадении срок заканчивается через пять минут
после исходного получения. Для точного контроля обращений при параллельной работе
сборщиков используйте изолированный тест `apps/api/tests/shared-schedule.integration.test.ts`.
Общий счётчик квоты учитывает и другие процессы. При откате приложения предыдущий
клиент игнорирует представление. Историю миграций не изменяйте.

## Карты турниров для подбора пятёрок

С 22 декабря 2026 служба `dota-tournament-maps` проверяет активные турниры
каждые полчаса в 12 и 42 минуты UTC. За запуск обрабатывается одна лига,
начиная с ещё не обработанной или самой старой. Повтор для лиги возможен
через 55 минут. Время следующей попытки после ошибки карты отложено
минимум на 90 минут с учётом Retry-After. Справочник лиг хранится 12 часов.
При трёх лигах полный круг занимает около полутора часов. Проверить состояние на VPS
можно так

```sh
systemctl list-timers dota-tournament-maps.timer --all
journalctl -u dota-tournament-maps.service -n 12 -o cat --no-pager
runuser -u postgres -- psql -X -d dota_operations_stage -c "SET ROLE dota_operations_sync; SELECT stage,league_id,checked,jsonb_array_length(body::jsonb->'maps') AS maps FROM tournament_maps.available ORDER BY stage"
```

Читаются последние 100 карт лиги за 30 суток. Для поиска по парам используется
индекс за десять суток и один запрос игроков по списку до 100 проверенных ID.
При обычном поиске один запрос Explorer содержит до 50 недостающих карт.
Для годовой лиги при свежем справочнике возможна
вторая страница после полной первой. Повторно в том же запуске не читаются
даже пропущенные ID. Если справочник обновлялся, остаётся один запрос Explorer.
Карты с обеими целыми пятёрками в кэше повторно не запрашиваются.
Если одна сторона неполная, её можно проверить повторно через шесть часов.
Оператору видны только активные этапы с кэшем до шести часов. При отсутствии
доступа остаётся ручной поиск. На ПК нужен доступ к обычному туннелю
`PANDASCORE_SHARED_DATABASE_URL` и версия API и веб-интерфейса с `tournament-maps`.

Используются роль ОС `dota-history-fill`, существующая локальная аутентификация
PostgreSQL и общий счётчик OpenDota в `dota_descriptive_history`. Лимит службы
два запроса за запуск, 30 в минуту, 72 в сутки и 1600 в месяц по общему счётчику.
Другие потребители могут исчерпать квоту раньше. В базу архива служба пишет
только расход квоты. В операционной БД создана отдельная схема `tournament_maps`.
У `dota_operations_sync` в ней есть только чтение представления `available`.

Для воспроизведения после сборки проекта выполните
`node tools/preparation/vps/tournament-maps/pack.mjs`. В пакете
`.tools/tournament-maps-release` проверьте `sha256sum --strict -c SHA256SUMS`
и хеш манифеста по доверенному каналу. Первая версия `collect.mjs` имеет
SHA-256 `6d98fa04ac3ee3ae80e68d34bbfd926f447895b9d5684e23e79560eca8309ed8`.
Версия с разделением сезонов имеет SHA-256 `collect.mjs`
`76a48aa75e57cae125674ce1393dc60e958e03a8de58ed52bef417d72e775f26`
и `season.sql` `2a3eb9c4ac83cfeaf3c09dc97832fbe5c04d6c5a072622b69bc8972c57eaa8fb`.
Пакет поиска по парам от 22 декабря [проверен на копии VPS](AUTOMATIC_UPCOMING_PREPARATION.md#проверка-поиска-по-парам-на-копии-vps).
SHA-256 `collect.mjs`
`2b736ae215d3ef1cdc2eafe33390e7cf701f01240ce93bb3d050566c43bf5c02`,
`pairs.sql` `f9094336d250e99d5f6b8e717ec8075018c82f0ce7ac993045d638cb6f4a1170`.
До первой установки восстановите свежий дамп операционной БД в изолированную
копию `prep_trial_<16 hex>`, разрешите подключение служебной роли. На копии
выполните `psql -X -v ON_ERROR_STOP=1 -f install.sql -f season.sql -f pairs.sql` от postgres и
`node collect.mjs prep_trial_<16 hex>` от служебной роли. Пробный запуск
использует реальный OpenDota и общую квоту. Проверьте повтор и доступ оператора.
Для первой рабочей установки примените тот же SQL один раз в
`dota_operations_stage` со схемой 114. Путь `/opt/dota-tournament-maps/current`
должен вести к проверенному пакету. Установите оба unit-файла в
`/etc/systemd/system`, выполните `systemctl daemon-reload`, проверьте разовый
запуск и включите таймер. Для остановки новых запусков используйте
`systemctl disable --now dota-tournament-maps.timer`. После завершения активного
запуска старые записи исчезнут из выдачи по сроку действия. Другие службы
останавливать не нужно.

При обновлении с первой версии примените сначала `season.sql`. Если разделение
сезонов уже установлено, нужен только `psql -X -v ON_ERROR_STOP=1 -f pairs.sql`.
Каждый новый SQL применяйте один раз при неактивной службе, сначала на копии,
затем после проверки в рабочей БД. SQL использует общую с процессом блокировку. Переключите ссылку
`current` на проверенный выпуск и запустите службу. Смена таймера не нужна.
Проверьте `checked`, `scanned`, `filtered` и число карт в выдаче оператора.
Статус `awaiting_fixtures` означает отсутствие однозначной пары для сезона.
При откате с поиска по парам на выпуск с разделением сезонов сохраняются
годовые лиги. После возврата ссылки запустите службу для пересборки списка
доступных этапов, сохранив дополнительные поля БД.

22 декабря 2026 года [переход на поиск по парам выполнен](AUTOMATIC_UPCOMING_PREPARATION.md#рабочая-проверка-cis-battle).
Резервная копия до перехода хранится на VPS в каталоге root, маска имени
`operations-before-tournament-pairs-20261222-*.dump`, режим 0600. Архив
проверен чтением через `pg_restore`. SHA-256
`c071f54160c051e80a82b41311718b2655ff600874581e913c155a2519cf778a`.
Повторно применять `pairs.sql` на рабочей БД не нужно.

#### Резервный источник Valve для редактора

Выпуск проверен [на изолированной копии](AUTOMATIC_UPCOMING_PREPARATION.md#резервный-сбор-valve-на-копии-vps).
22 декабря в 20:07 МСК [установлен и проверен на VPS](AUTOMATIC_UPCOMING_PREPARATION.md#рабочая-проверка-valve).
До переключения сохранён дамп `/root/operations-before-tournament-valve-20261222-x9f1ICZh.dump`
в режиме 0600. Проверены оглавление и полное чтение с помощью pg_restore.
SHA-256 `78458785d0e4590cf8bddc6a6bf1bb24a836f60ce89476ce1b525d1b3975074d`.
Предыдущий выпуск `20490471` сохранён на сервере. Повторно применять
`valve.sql` на рабочей службе не требуется.
Пакет собирается через `node tools/preparation/vps/tournament-maps/pack.mjs`.
Контрольные суммы SHA-256 проверенного выпуска приведены ниже.

| Файл | SHA-256 |
|---|---|
| Архив ПК1 `.tools/m103b-release.tar.gz` | `30dba26cdb7e7234ed41213bc837784cc9477fad1de18599e0bd02e60a517552` |
| collect.mjs | `ff6051677ff428188d15231aa21d2c7313db8bbf81ebd0ba7f9d45e9eca0723a` |
| valve.sql | `9522fbf50860f0e85f87ed5eabe308657a5f2f50bc129054d73004aef3ba31ce` |
| valve-rollback.sql | `71722fec7048c464e7aad508621f50117e024240b15767add8fe7f7a2e75922d` |

Для новой проверки на копии после `pairs.sql` примените `valve.sql`
от postgres. Из каталога проверенного пакета под ролью `dota-history-fill`
выполните `node collect.mjs prep_trial_<16 hex> --valve-only`. Этот режим
доступен только на тестовой БД. Он обращается к Valve, не расходует квоту
OpenDota. Параметр допускается только в пробном запуске. Для проверки
доставки смотрите `tournament_maps.available` через `dota_operations_sync`.
Для одного этапа допустима максимум одна строка. У оператора нет доступа
к внутренним таблицам и исходному представлению OpenDota.

При согласованном рабочем обновлении сохраните дамп операционной БД
и предыдущий путь `current`, остановите таймер и дождитесь завершения службы.
Проверьте манифест и systemd unit. На выпуске с `pairs.sql` нужен только
`valve.sql`. Переключите пакет и обновите unit службы с лимитом 240 секунд,
выполните `systemctl daemon-reload`. При обычном запуске без аргументов
служба проверяет сначала OpenDota, затем Valve. Смотрите обе записи журнала.
Статус `partial` означает сохранение прогресса, `waiting` — ожидание срока,
`deferred` — ошибку источника или сверки. Убедитесь в работе таймера.
Для отката остановите таймер, дождитесь завершения службы, примените
`valve-rollback.sql`, верните прежний пакет и unit, перечитайте systemd
и возобновите таймер. Прежнее представление OpenDota восстанавливается.
Закрытые таблицы Valve остаются без прав служебной роли. Перед повторным
включением примените `valve.sql` из того же выпуска.

#### Сбор пятёрок EPL SEA

23 декабря 2026 года в 01:07 МСК [установлен и проверен выпуск EPL SEA](AUTOMATIC_UPCOMING_PREPARATION.md#рабочая-проверка-epl-sea)
из коммита `1f2ad8a5`. На сервере ссылка `current` ведёт в каталог с именем
по SHA-256 архива. Unit службы и таймер не изменены. В рабочей БД поверх
`valve.sql` применён только `recent-leagues.sql`. У dota_operations_sync
доступ на чтение представления, нет записи и доступа к valve_state.

Дамп до обновления сохранён в режиме 0600 под
`/root/dota-tournament-maps-before-fde7c454b1ce0e23/operations.dump`.
SHA-256 `9cb565386df49eeabf712ebc1fed7714f0f78d3d50f88d585bcfa5ccc9e45564`.
Проверено полное восстановление в изолированную базу. В том же каталоге
сохранены предыдущий путь в `previous` и выпуск `package.tar.gz`.

Проверка без записи

```sh
set -eu
cd /opt/dota-tournament-maps/current
test "$(pwd -P)" = "/opt/dota-tournament-maps/fde7c454b1ce0e2358eb0c9b6da5d7beb0e9ad1bca4d862b31644b0f77b4c31f"
echo 'd7cbe9a76f081d1bb7a0d825516cb181c97745d54a823109e8aca980b4d334f6  SHA256SUMS' | sha256sum --strict -c -
sha256sum --strict -c SHA256SUMS
systemctl is-active dota-tournament-maps.timer
systemctl show -p Result dota-tournament-maps.service
journalctl -u dota-tournament-maps.service -n 8 --no-pager -o cat
```

Для возврата на 30dba26c остановить таймер, дождаться неактивной службы,
проверить предыдущий пакет и применить `recent-leagues-rollback.sql`
текущего выпуска от postgres в dota_operations_stage. Атомарно вернуть
ссылку current на прежний каталог, запустить таймер и сверить список этапов.
Откат представления проверен на копии. Восстановление всей БД для штатного
отката не требуется.

#### Проверка установленного выпуска 30dba26c без записи

```sh
set -eu
cd /opt/dota-tournament-maps/current
test "$(pwd -P)" = "/opt/dota-tournament-maps/30dba26cdb7e7234ed41213bc837784cc9477fad1de18599e0bd02e60a517552"
echo '48b9ab5492bc027ee1027904259fdc3160f804c7f0a10dc034bfa9e68549ebc4  SHA256SUMS' | sha256sum --strict -c -
sha256sum --strict -c SHA256SUMS
systemctl is-active dota-tournament-maps.timer
systemctl show -p ActiveState -p Result -p TimeoutStartUSec dota-tournament-maps.service
```

#### Проверка прежнего выпуска OpenDota 20490471 после отката

```sh
set -eu
cd /opt/dota-tournament-maps
test "$(readlink -e current)" = "$PWD/20490471ec82c47366c7f90fef38a2de0ae64a47ba67381b9d58b22a0d8c2292"
cd 20490471ec82c47366c7f90fef38a2de0ae64a47ba67381b9d58b22a0d8c2292
echo 'ec99fc6136d537427b9105fdf0463556db7edeb91756215cdfd16a78264c55fd  SHA256SUMS' | sha256sum --strict -c -
sha256sum --strict -c SHA256SUMS
systemd-analyze verify ./dota-tournament-maps.service ./dota-tournament-maps.timer
systemctl show -p ActiveState -p Result dota-tournament-maps.service
```

Для перехода с выпуска `28a6ca60` на другой установке требуется только `pairs.sql`. Перед применением сохраните
резервную копию БД. Проверьте отсутствие `pair_index` в `tournament_maps.directory`
и `allowed_ids` в `tournament_maps.selection`. При частичном обновлении
остановитесь и сверьте схему с SQL. После переключения проверьте контрольные
суммы выдач, число карт для действующих этапов и повторный запуск. Число
карт меняется по расписанию, снимок проверки не задаёт постоянную норму.

Индекс пар общий для всех этапов, обновляется при необходимости раз в четыре
часа. При 1001 строке ответ отклоняется как потенциально неполный. После ошибки
действует пауза минимум 90 минут с учётом Retry-After. Статус `indexed`
означает, что два запроса ушли на справочник и индекс. Составы запрашиваются
со следующего запуска. В `discovered` проверьте этап, ID лиги, число встреч
и карт. При изменении расписания выдача со старыми картами скрывается,
пока кэш не будет обновлён. Оператор читает только `available`.

## Дозагрузка карт для составов

Проверка с операторского ПК при настроенном подключении к описательному архиву
через `DESCRIPTIVE_HISTORY_DATABASE_URL` и собранных пакетах проекта

```sh
node --env-file=.env tools/preparation/vps/history-fill/status.mjs
```

`last` показывает последний цикл с заявками. При `stale=true` (старше 35 минут)
или `last=null` проверить, есть ли заявки в `preparation_authority.gap_requests`,
затем таймер и журнал. Пустая очередь не пишет строку. `awaitingExposure`
показывает число карт без допуска. При `due=0` протоколы не запрашиваются.

```sh
systemctl list-timers dota-history-fill.timer --all
journalctl -u dota-history-fill.service -n 10 --no-pager
```

Служба запускается в 04, 19, 34 и 49 минут каждого часа UTC на 42-й секунде.
Лимиты OpenDota для этой службы без токена — 6 запросов на запуск, 30 в минуту,
96 в сутки и 2000 в месяц. После ошибки протокола повтор отложен на сутки.
Остановка новых запусков — `systemctl disable --now dota-history-fill.timer`.
Дать активному запуску завершиться. Миграцию и данные сохранять.

### Первая установка на базе с миграцией 111

1. После `pnpm build` выполнить `node tools/preparation/vps/history-fill/pack.mjs`.
   Из `.tools/history-fill-release` взять только файлы из SHA256SUMS и сам манифест.
   На VPS проверить доверенную контрольную сумму пакета и `sha256sum --strict -c SHA256SUMS`.
2. Сохранить резервные копии обеих БД и проверить восстановление на отдельных
   копиях `prep_trial_<16hex>` и `codex_descriptive_<16hex>`. Нужны системный
   пользователь и группа `dota-history-fill` без входа в оболочку, локальный
   PostgreSQL peer и Node из `/opt/dota-dl30-runtime/bin/node`.
3. Сначала на копиях от postgres выполнить в каталоге пакета
   `psql -X -d <операционная_БД> -v checksum=<SHA256_файла_112> -f install.sql`,
   затем `psql -X -d <архив> -f install-archive.sql`. Первый скрипт проверяет
   миграцию 111, создаёт ограниченную роль и применяет 112 однократно.
   Запустить как пользователь службы `node fill.mjs codex_descriptive_<16hex> prep_trial_<16hex>`
   дважды с теми же именами. Проверить кэш, число запросов и отсутствие изменений
   в списке допуска. Копии используют настоящий OpenDota.
4. После проверки применить скрипты в том же порядке к `dota_operations_stage`
   и `dota_descriptive_history` только при первичной установке. Указать
   `/opt/dota-history-fill/current` на проверенный каталог выпуска, установить
   service и timer в `/etc/systemd/system`, выполнить `systemctl daemon-reload`,
   `systemctl start dota-history-fill.service`, проверить сводку и включить
   `systemctl enable --now dota-history-fill.timer`. Без аргументов служба
   использует рабочие базы. На VPS ПК1 этот выпуск уже установлен 21 декабря.

## Серверная подготовка составов

Состояние на 21 декабря 2026 года описано в [отчёте первого прохода](AUTOMATIC_UPCOMING_PREPARATION.md#первый-рабочий-проход) и [проверке истории](AUTOMATIC_UPCOMING_PREPARATION.md#история-и-роли).
Проверка с операторского ПК использует обычный туннель API. Она выводит последние
результаты по стадиям без данных игроков. Если стоит `previousPass`, показан
предыдущий проход после сбоя или во время обновления. Поле `changed` означает,
что с момента сверки изменилась общая версия. Пустая очередь сама по себе
не подтверждает работоспособность таймера.

```powershell
node --env-file=.env tools/preparation/vps/status.mjs
```

На сервере проверить состояние и фактическую работу службы.

```bash
systemctl is-enabled dota-preparation.timer
systemctl list-timers dota-preparation.timer --no-pager
systemctl show dota-preparation.service -p Result -p ExecMainStatus
journalctl -u dota-preparation.service -n 25 -o cat --no-pager
```

Для сборки из корня проекта выполнить `pnpm install --frozen-lockfile`,
`pnpm build`, затем `node tools/preparation/vps/pack.mjs`. Каталог
`.tools/preparation-release` содержит пакет и SHA256SUMS. На сервере используются
Node из `/opt/dota-dl30-runtime/bin/node`, зашифрованная служебная учётная информация
PandaScore, PostgreSQL 16 с локальным peer-входом, `schedule_feed.pages`,
`bo3_watch.rosters` и общая квота. Ключ в пакет не входит.

Для [подбора аккаунтов по картам](AUTOMATIC_UPCOMING_PREPARATION.md#подбор-недостающих-аккаунтов-для-одного-турнира)
в пакет входит отдельный `stage-accounts.sql`. После установки схемы
и представления `tournament_maps.available` сначала проверить пакет
на изолированной копии `prep_trial_…` под postgres командой
`psql -X -v ON_ERROR_STOP=1 -d "$trial" -f stage-accounts.sql`.
Службе нужны чтение представления и отдельных столбцов двух таблиц
решений об организациях для проверки отмен и конфликтов. Права записи
не добавляются. Проверить работу от имени `dota-preparation` с доступом
и без него, повтор и отсутствие новых общих привязок. Отдельно проверить
числовые свидетельства в целевой БД. Выдача прав их не переносит.

Первая установка на базе после миграции 108 выполняется из каталога сборки.
Создать системного пользователя `dota-preparation` без входа, проверить
`sha256sum --strict -c SHA256SUMS` и восстановление свежей резервной копии.
Администратор PostgreSQL выполняет `operator.sql` на `dota_operations_stage`
для общей квоты. Восстановленная копия с именем `prep_trial_` и 16 случайными
шестнадцатеричными знаками используется для репетиции. На ней выполнить
`psql -X -v ON_ERROR_STOP=1 -v checksum="$(sha256sum 109_preparation_worker.sql | cut -d' ' -f1)" -d "$trial" -f install.sql`.
При наличии 109 пропустить `install.sql`. Для перехода с 109 на 110
из каталога проверенной сборки администратор PostgreSQL выполняет

```bash
psql -X -v ON_ERROR_STOP=1 -d dota_descriptive_history -f archive-reader.sql
psql -X -v ON_ERROR_STOP=1 -v checksum="$(sha256sum 110_preparation_history.sql | cut -d' ' -f1)" -d "$trial" -f install-history.sql
```

Служба получает чтение карт и представления полей линий без доступа к полному
ответу OpenDota. На копии для проверки одной истории отложить `next_at` всех
стадий на час. Первый запуск выводит счётчики `history`, второй сразу после
него пропускает свежий кэш. После проверки применить `install-history.sql` с
тем же checksum на `dota_operations_stage`. На VPS миграция 110 уже установлена.
В `status.mjs` смотреть `history.pending`, `stale`, `noExactFive`, `insufficient`,
`conflicting`, `stable` по заявкам каждой стадии. Устойчивые позиции могут уже
быть назначены владельцем. При ошибке `preparation_history_failed` проверить
права чтения архива. Обычная сверка составов продолжает работать.

Для перехода с 110 на 111 на восстановленной копии выполнить
`psql -X -v ON_ERROR_STOP=1 -v checksum="$(sha256sum 111_preparation_scope.sql | cut -d' ' -f1)" -d "$trial" -f install-scope.sql`.
Проверить запись и отмену наблюдения ролями операторов только на копии.
Для полного прогона запустить `worker.mjs "$trial"` от пользователя службы с тем же
`LoadCredentialEncrypted`, что и в unit. Тестовый запрос учитывается в рабочей
квоте. После успеха повторить установку SQL на рабочей БД с тем же checksum.
Для текущего VPS это уже выполнено. При обновлении только кода SQL не повторять.

Сборки находятся в `/opt/dota-preparation/<SHA-256 архива>`, ссылка `current`
выбирает активную. Установить одноимённые service и timer в `/etc/systemd/system`,
проверить `systemd-analyze verify`, выполнить `systemctl daemon-reload`.
После успешного единичного запуска службы включить
`systemctl enable --now dota-preparation.timer`. Для паузы использовать
`systemctl disable --now dota-preparation.timer`, дождаться окончания текущего
прохода и проверить журнал. Откат кода выполняется переключением ссылки на
проверенную предыдущую сборку без удаления истории. Первая версия блокировала
всю стадию при пересечении игроков, поэтому после отката проверить 22676.

### Сравнение доступа к картам на копии

После сборки проекта выполните из корня

```sh
node tools/preparation/vps/pack-stage-evidence-trial.mjs --compare-access
```

Этот режим не читает локальные данные игроков. Пакет содержит
`compare.mjs`, `stage-accounts.sql` с защитой от рабочей БД и
`SHA256SUMS`. Для проверки возьмите свежую закрытую копию по инструкции
ниже. Восстановите права из снимка, отзовите CONNECT у PUBLIC, откройте
подключение роли `dota-preparation` и выполните
`SELECT observe_local_account_evidence()` на копии от postgres.
Не запускайте на копии таймеры и не импортируйте новые свидетельства.

Запускайте из каталога проверенного пакета на сервере. Переменная
`trial` содержит имя одноразовой базы, `stage` — числовой ID этапа
с причиной `account_link_missing`. Оба прохода должны уложиться в пять
минут с момента получения заявки. При истечении срока дождитесь нового
сбора и восстановите новую копию.

```bash
set -euo pipefail
[[ ${trial:?} =~ ^prep_trial_[a-f0-9]{16}$ && ${stage:?} =~ ^[1-9][0-9]*$ ]]
sha256sum --strict -c SHA256SUMS
compare_access() {
  runuser -u dota-preparation -- /opt/dota-dl30-runtime/bin/node compare.mjs "$trial" "$1" "$stage"
}
compare_access before
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$trial" -f stage-accounts.sql
compare_access after
```

Программа проверяет роль, права, активность этапа, числовой ID последней
заявки и её SHA-256. Каждый проход вызывает `prepareTeam` и откатывает
транзакцию. Сравнивайте результаты по одинаковым `stage`, `team`,
`receipt` и `fetchedAt`. Считайте отдельно совпадения на картах
(`candidates`), проверенные привязки в составе (`verified`) и готовность
с ролями (`status=ready`). `teamMaps` и `mapDays` считают стороны
с совпавшим названием в доступном списке. Значение null означает отсутствие
пригодного списка, ноль — отсутствие совпавших сторон в списке.
После каждого опыта удалите только свою копию, проверьте её отсутствие
и неизменность прав в рабочей БД, включая случай ошибки.

Для отдельной проверки изменённых пятёрок укажите в **обоих** вызовах
`compare.mjs "$trial" "$1" --include-changed "$stage"`. Можно передать
несколько разных этапов, пока все заявки свежие. Режим добавляет хеши
заявки и доступного списка карт, помечает `saved_five_changed` как
`control: true` и прерывает сравнение, если обработчик изменил такую
пятёрку или снял причину проверки. Эти команды учитывайте отдельно.

### Проверка подбора по известным аккаунтам

После сборки выполните в Bash с настроенным доступом оператора к БД.
Оба запроса работают только на чтение. Входные данные содержат частные
заявки и аккаунты. Передавайте их по каналу без промежуточного файла,
трассировки команд и вывода необработанного ответа в журнал.

```bash
set -o pipefail
psql -X -qAt -v ON_ERROR_STOP=1 -d dota_operations_stage \
  -f tools/preparation/vps/stage-account-holdback.sql |
  node tools/preparation/vps/stage-account-holdback.mjs
node tools/preparation/vps/stage-account-crosscheck.mjs --sql |
  psql -X -qAt -v ON_ERROR_STOP=1 -d dota_operations_stage |
  node tools/preparation/vps/stage-account-crosscheck.mjs --summarize
```

Первая команда берёт готовые заявки из пяти игроков с сохранённой к моменту
проверки привязкой. Квитанция должна быть свежей на момент прохода,
список OpenDota должен быть доступен к этому времени и моложе шести часов.
Она исключает из входа подбора одну или две привязки и сравнивает ответ
с исходными Steam32. Неполное совпадение пары считается ошибкой.
15 вариантов одной заявки зависимы. Этот опыт проверяет только
`matchRegisteredFive`, без записи, проверки ролей и выдачи прав.

Вторая команда сверяет одиночные подсказки каталога в текущем снимке
с фактическими сторонами доступных карт за последние 30 дней. Проверяет
источник и контрольную сумму, различает отсутствие списка, стороны и
полных данных. При незавершённом обновлении дождитесь окончания прохода.
Одна лига может обслуживать несколько этапов. Совпадение названия
и присутствие Steam32 на стороне не доказывают, кто из игроков заявки
использовал аккаунт. Ни один отчёт не разрешает запись связи.

### Проверка подсказок по истории организаций

После сборки выполните в Bash с доступом оператора к обеим базам VPS.
Укажите числовой ID этапа. Используйте `psql` с отключёнными настройками
пользователя и остановкой при ошибке. Между запросами `psql` переключит
соединение на `dota_descriptive_history` того же сервера.

```bash
set -o pipefail
node tools/preparation/vps/organization-account-review.mjs --sql 22648 |
  psql -X -qAt -v ON_ERROR_STOP=1 -d dota_operations_stage |
  node tools/preparation/vps/organization-account-review.mjs --summarize
```

Для локальной сверки по игрокам замените `--summarize` на `--players`.
Массивы `appearances` содержат число карт для каждого ника из `players`
в том же порядке. Не сохраняйте промежуточный вывод psql. Сводка без
ников подходит для журнала. Обе транзакции работают только на чтение,
у каждой своё время снимка. Во вторую БД передаются только названия
команд из заявок с пропусками. При незавершённом проходе службы, спорных
подсказках или несовместимых протоколах обработчик останавливается.

Фильтр сравнивает полные названия после нормализации Unicode, регистра
и крайних пробелов. Группы разделены по ID организации, источнику и лиге.
Valve даёт дополнительные свидетельства участия за 30 дней. Архив
OpenDota содержит завершённые принятые pro-карты за весь доступный период.
Проверяются ID, старт и десять исходных слотов каждой архивной карты.
При повторе одной стороны приоритет имеет согласованная архивная запись.
Итог считает места в заявках один раз, даже если аккаунт найден в нескольких
группах. Время получения данных не переносится на дату матча. Отчёт не
меняет составы, привязки организаций или обучающие выборки.

### Проверка числовых свидетельств на копии

Для [случая Kalmychata](AUTOMATIC_UPCOMING_PREPARATION.md#проверка-kalmychata-на-копии-vps)
используется отдельный проверочный пакет. После `pnpm build` на ПК1 выполнить

```powershell
node --env-file=.env tools/preparation/vps/pack-stage-evidence-trial.mjs 194979527 363739653
```

Сборщик принимает один или два разных основных Steam32. Проверяет
единственность решения, источник OpenDota, контрольную сумму и квитанцию
локальной БД. В новом приватном каталоге `.tools/stage-evidence-*` лежат
сценарий, SQL и SHA256SUMS. Файл import.sql содержит свидетельства.
Оставить его вне Git, доступа других пользователей и журналов.

1. Восстановить свежий снимок `dota_operations_stage` в отдельную БД
   `prep_trial_` с 16 случайными шестнадцатеричными знаками. Владелец базы
   `dota_operations_loader` нужен для проверки внешних ключей. Ограничить
   подключение к копии. Восстановить права из снимка. Не подключать таймеры.
2. Проверить SHA256SUMS и свежесть заявки. Нужна последняя квитанция службы
   моложе пяти минут. При устаревании использовать новую копию после следующего
   сбора. В копии изолировать подписку одной команды от других запросов
   `history_demand`. Для этого теста исходное покрытие выбранной пятёрки
   должно отсутствовать или быть старше 15 минут.
3. В каталоге пакета от имени postgres применить `stage-accounts.sql`
   к копии. Сценарий trial.mjs запускается от системного пользователя
   `dota-preparation` через локальный сокет. Передать службе доступ на чтение
   только trial.mjs. Проверка не расходует квоту провайдеров. Чтение
   `dota_descriptive_history` происходит в транзакции только для чтения.

```bash
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$trial" -f stage-accounts.sql
runuser -u dota-preparation -- /opt/dota-dl30-runtime/bin/node trial.mjs "$trial" 22677 134208 missing
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$trial" -v target="$trial" -f import.sql
runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d "$trial" -v target="$trial" -f import.sql
runuser -u dota-preparation -- /opt/dota-dl30-runtime/bin/node trial.mjs "$trial" 22677 134208 verified
```

4. Второй импорт добавляет ноль фактов. Квитанции фиксируются в новой
   транзакции после записи. Сверить число фактов с квитанциями именно
   этой копии. При отсутствии ролей проверить `preparation_authority.gap_requests`.
   Для отрицательного теста в той же копии через `save_general_lineup`
   сохранить тестовую ручную пятёрку с другими ID участников. Запустить
   trial.mjs с аргументом `manual` вместо `verified`. Ожидаются
   `shared_accounts_changed`, сохранение ручной ревизии и снятие подписки.
5. После проверки закрыть подключения и удалить только созданную тестовую
   базу, сверив её имя. Проверить отсутствие изменений в рабочей БД.
   Сценарий переноса не устанавливается в рабочую службу.

Локальный тест `node --test tools/preparation/vps/stage-evidence.integration.test.mjs`
использует отдельный экземпляр PostgreSQL 16 на loopback с пользователем
postgres и двумя временными БД. Указать `DATABASE_URL` этого экземпляра
и при необходимости путь к psql через `PSQL_BINARY`.

### Повторное использование ролей на копии

Режим `confirmed` пакета `trial.mjs` проверяет уже записанный общий
шаблон владельца на свежей заявке этапа. Он не передаёт роли из
диагностических отчётов. Для [проверки Kalmychata](AUTOMATIC_UPCOMING_PREPARATION.md#повторная-подготовка-kalmychata-после-подтверждения)
начать с отдельной копии по инструкции выше. Остановиться после повтора
импорта свидетельств, до проверки `manual`. Нужны один активный владелец,
отсутствие общей пятёрки и отсутствие решения на выбранном этапе.

В копии воспроизвести первое сохранение через штатную функцию ПК1.
Параметр psql `lineup` содержит массив из пяти объектов с полями
`providerPlayerId` и `accountId` в виде строк и числом `role` от 1 до 5.
Сопоставить ID и позиции с подтверждением владельца. Использовать
только тестовую копию, поскольку общий шаблон действует и за пределами этапа.
Выполнить в отдельной сессии psql от postgres, передав имя копии
через `-v target="$trial"` и массив через `-v lineup="$lineup"`.

```sql
\set ON_ERROR_STOP on
SELECT current_database() = :'target' AND current_database() ~ '^prep_trial_[a-f0-9]{16}$' AS trial_ok \gset
\if :trial_ok
BEGIN;
SET LOCAL SESSION AUTHORIZATION dota_registry_pc1;
SELECT gen_random_uuid() AS token \gset
SELECT preparation_authority.save_general_lineup(134208,0,:'token','roles',:'lineup'::jsonb);
SELECT preparation_authority.save_general_lineup(134208,0,:'token','roles',:'lineup'::jsonb);
COMMIT;
\else
\echo wrong_database
\quit
\endif
```

Оба вызова должны вернуть 1. Затем запустить в каталоге пакета

```bash
runuser -u dota-preparation -- /opt/dota-dl30-runtime/bin/node trial.mjs "$trial" 22677 134208 confirmed
```

Ожидаются два результата `ready`, изменение только на первом запуске
и источник ролей `general:134208`. Перестановка участников и замена
одного ID проверяются на синтетических заявках в отдельной транзакции.
После отката проверить исходную квитанцию, одно решение и одну запись
запроса. Удалить копию по шагу 5. При устаревании заявки повторить
на свежей копии без изменения времени источника.

### Проверка доставки подтверждений между копиями

Для S2-01 / stage-evidence-sync нужны две разные одноразовые копии
на одном узле PostgreSQL. Скрипт проверяет перенос одного нового состава
через `syncTable`, `syncRosterEvidence` и `prepareTeam`. Он не устанавливает
процедуры, не выдаёт права и не запускает таймеры. Тест меняет обе копии.
Для повторной проверки с начала нужны новые копии.

1. Взять свежую заявку без конфликтов и ровно с пятью участниками.
   Подготовить приёмник по [инструкции восстановления](#проверка-числовых-свидетельств-на-копии).
   Нужны уже установленные на момент снимка процедуры `operations_sync`.
   Этап должен быть виден в `preparation_authority.stage_scope` без
   ошибки, а срок `next_at` должен оставаться в будущем до конца проверки.
   Не применять `import.sql` к приёмнику. Закрыть подключения и создать
   источник из того же снимка. У каждой базы должно быть собственное имя
   вида `prep_trial_` с 16 случайными шестнадцатеричными знаками.
   Отозвать подключение PUBLIC на обеих. Для существующих фактов вызвать
   `SELECT observe_local_account_evidence()` отдельно в каждой копии.
   Если снимок на версии 114, после клонирования применить
   [миграцию 115](#установка-проверки-версии-заявки) только на приёмнике.
2. Только на источнике выровнять последовательности ID по последним
   записям в `teams`, `expected_roster_catalogue_bindings`,
   `provider_player_links`, `owner_lineup_templates`. Оперативный перенос
   вставляет явные ID. Воспроизвести на источнике одно или два проверенных
   свидетельства с ПК1 через проверочный `import.sql`. Сверить их SHA-256.
   В остальном обе базы должны совпадать. У команды ещё нет локальной
   организации PandaScore, сохранённой пятёрки или решения.
3. В приватном JSON указать строковые `stage`, `team`, `otherStage` (ID
   этапа, команды и другого этапа), массив `primary` с SHA-256 свидетельств
   и массив `manual` с пятью тройками `providerPlayerId`, `accountId`, `role`.
   Оба ID передаются строками, позиции числами по порядку от 1 до 5.
   Использовать подтверждение владельца. Поле `synthetic` равно `false`
   для исходной заявки и `true` только для тестовой с `adapterVersion`
   равной `synthetic-v1`. При истечении срока дождаться нового сбора.
4. На узле с проверенной сборкой проекта и Node.js 22+ выполнить из
   корня репозитория через локальный сокет. Для теста используются отдельные
   сеансы PostgreSQL под правами загрузчика, синхронизации, ПК1, ПК2 и службы.
   Файл входа хранить вне Git. Запускать исходный модуль из проекта.

```bash
runuser -u postgres -- node tools/preparation/vps/run-stage-sync-trial.mjs "$source_copy" "$target_copy" "$private_input"
```

5. Проверить отказ ранней доставки, перенос 1 команды, 1 записи каталога,
   1 привязки, 5 связей и 1 шаблона, затем `identity_unverified` до доставки.
   После доставки ожидаются `ready`, ровно одно решение этапа, отсутствие
   общего шаблона и нулевой повтор. В `checks` ожидается
   `["review","ready","ready"]`. На каждом шаге оба оператора должны
   видеть результат для одного запроса сохранения пятёрки и ролей,
   с тем же этапом, командой, версиями и причинами.
   Скрипт также проверяет отсутствие ролей
   для `otherStage`. Закрыть подключения и удалить только созданные копии
   после проверки их имён, включая случай неудачного теста.

Тест моделирует сохранение на уровне репозиториев и передачу выбранных
таблиц. Он не проверяет нажатие кнопки в браузере или полный плановый
цикл копирования всех данных. Общая кнопка сохранения может записать
роли без ограничения этапом.

### Наблюдение за стадией

На VPS установлена миграция 111. Для [автоматического обхода расписания](AUTOMATIC_UPCOMING_PREPARATION.md#охват-расписания)
достаточно активного таймера. Проверяйте `discovery.last_page`, `last_size`,
`last_at`, `failure` и `capped` в отчёте `status.mjs`. Стадии из расписания
включаются сами. Если пары ещё не опубликованы, оператор с готовым туннелем
и собранными пакетами может указать ID стадии PandaScore и срок в UTC.

```powershell
node --env-file=.env tools/preparation/vps/status.mjs
node --env-file=.env tools/preparation/vps/watch-stage.mjs $stage $revision $until
```

`$stage` — числовой providerTournamentId. Для новой стадии `$revision` равна
0, для существующей берётся из `pins` последнего отчёта, включая выключенные.
`$until` — дата окончания в формате `YYYY-MM-DDTHH:mm:ss.sssZ` в пределах
30 суток либо `off` для отмены. До 20 одновременно включённых стадий.
При конфликте обновить отчёт и проверить изменение другого оператора.
Обе роли могут добавлять ревизии, у службы нет права менять подписки.
Выбор стадии в браузере сам по себе такую подписку не создаёт.

| Артефакт на VPS | SHA-256 |
|---|---|
| Архив до установки, `preparation-before-worker-mtsUcvhI.dump` | `37f143efb1c3a9945d39555b4bb8b7b50ac5f433a4f2d2b5f1b9f525be4a9303` |
| Архив после установки, `preparation-after-worker-IZ7Tdkfy.dump` | `06f2d9adeb67867ecca4eed01dd1d2673a4f7b29dc239697d58096d8a1fcb34e` |
| Первая сборка | `00638a72847c7bed2e146409b6f7e2f5c714108551db585d3ae1b02a5886d6e6` |
| Действующая сборка | `6922d4f4236392ba451fa5c2430b06d9638e321f52c1c501ffad05dd92c9dd3a` |

Обе резервные копии восстановлены с проверкой на отдельной БД. Копии на том же
VPS не защищают от потери всего сервера.

[Описательный архив патчевой практики](DESCRIPTIVE_HISTORY_SOURCE.md#общий-архив-и-очередь-патчей-на-vps) перенесён в отдельную dota_descriptive_history. Таймер dota-descriptive-patch обслуживает очередь патчей независимо от ПК; [отдельный feed](DESCRIPTIVE_REGISTRY_FEED.md) пополняет карты из общего индекса. Полнота DL30 и регулярный внешний backup пока открыты. Источник приложения — DESCRIPTIVE_HISTORY_DATABASE_URL, роли обоих ПК только SELECT.

[Монитор BO3 и сигналы об остановке](S3_09_UPCOMING_BO3_MONITOR.md#автономный-сбор-на-vps) ведут закрытый журнал независимо от операторских ПК.

Для [автономного поиска Steam32](S3_09_UPCOMING_BO3_MONITOR.md#автономный-поиск-steam32-на-vps) работает отдельный таймер `dota-bo3-accounts.timer`. На ПК смотреть готовые отчёты через `node --env-file=.env tools/research/bo3-vps/accounts.mjs --server`. Если отчёт долго не появляется, проверить `journalctl -u dota-bo3-accounts.service -n 10` и свежесть основного цикла.

Для автоматической проверки подготовленных реплеев Draft Lab используйте [очередь H3 на VPS](S3_04_H3_VPS_REPLAY_QUEUE.md).

## Исследовательский реестр

Для выделенной PostgreSQL общего реестра, доступа с двух ПК и восстановления файлов используйте [руководство общего реестра](SHARED_RESEARCH_REGISTRY.md).

### Потеря подключения рабочего ПК к расписанию

20 декабря 2026 года обновление расписания возвращало HTTP 200 со `status:stale` и `reason:source_unavailable`. Проверка прямого чтения общей БД обнаружила `ECONNREFUSED` на локальном порту 55433. Прежний SSH-процесс завершился с `Connection reset`. Это потеря операторского подключения. На VPS продолжала появляться свежая страница расписания.

Восстановлен прежний SSH-туннель скрытым процессом с имеющимися ключом клиента и закреплённым ключом хоста. Затем чтение общей БД и кнопка «Обновить расписание» прошли. Получены 20 встреч, `status:ready`, `reason:null`. [Проверка](evidence/schedule-connection-recovery-20261220.json). Перезапуск API не понадобился. Дополнительного обращения к PandaScore не было.

При повторении проверить доступность локального порта туннеля, состояние SSH-процесса и его stderr. Не считать общий `source_unavailable` доказательством отказа PandaScore. Подключение восстанавливать с прежним закреплённым ключом хоста по инструкции общего реестра. Не отключать проверку ключа и не выводить строки подключения.

`ServerAliveInterval` помогает обнаруживать разрыв, но сам по себе не перезапускает завершившийся SSH-процесс. После первоначального восстановления на ПК1 включён [контроллер переподключения](RESEARCH_TUNNEL_RECOVERY.md). Он работает скрыто, сохраняет проверку ключа и повторяет только сетевые подключения с ограниченной задержкой. Управление — команды `status`, `reconnect` и `stop`. Разделение причин общей БД и PandaScore в интерфейсе пока остаётся открытым.

## Наблюдение за январским расписанием H2

Состояние доступно владельцу на странице `/monitoring`. [Контракт, часы и подключение](OBSERVABILITY.md#obs-01--экран-состояния-источников-h2). Отдельная служба `dota-h2-status` публикует сохранённую сводку раз в минуту и не обращается к игровым API.

Для проверки издателя на VPS использовать `systemctl list-timers --all --no-pager dota-h2-status.timer`, `systemctl show dota-h2-status.service -p Result -p ExecMainStatus` и `journalctl -u dota-h2-status.service -n 10 --no-pager -o cat`. Для приостановки издателя выполнить `systemctl disable --now dota-h2-status.timer`. Основной `dota-h2-publications.timer` при этом продолжит свой график, а экран спустя три минуты покажет устаревание сводки. Таблицу и сохранённые отчёты не удалять.

С 20 декабря 2026 года [служба](../tools/research/h2-vps/dota-h2-publications.service) и [таймер](../tools/research/h2-vps/dota-h2-publications.timer) работают на VPS независимо от ПК1 и ПК2. Цель — обнаружить изменения FISSURE и DL31 вне первой страницы ближайших встреч. [Первый опрос](S3_04_H2_COLLECTION_INTAKE_20261211.md#почасовое-наблюдение-на-vps) и [значения статусов](S3_04_H2_COLLECTION_INTAKE_20261211.md#автономное-наблюдение-за-публикацией-расписания).

### Чтение истории состояния

С 20 декабря история ошибок и восстановления доступна владельцу на том же экране. [Правила записи и API](OBSERVABILITY.md#история-ошибок-и-восстановления). Данные поступают от прежнего издателя автоматически. Новая публикация одинакового состояния не добавляет событие. Время наблюдения и записи показано раздельно.

На действующей БД `dota_operations_stage` однократно установлено [history.sql](../tools/research/h2-vps/history.sql) после [status.sql](../tools/research/h2-vps/status.sql). Повторно выполнять этот forward-only SQL нельзя. Для новой установки выполнить его транзакционно от имени `dota_operations_loader` до запуска издателя. Исторические миграции приложения не изменять.

Для проверки количества и часов без исходного payload использовать запрос под ролью с правами чтения

```sql
SELECT id::text, recorded_at, payload_text::jsonb->>'observedAt' AS observed_at
FROM h2_monitor.history
ORDER BY id DESC LIMIT 10;
```

История начинается с первой сохранённой сводки. Не считать отсутствие событий доказательством отсутствия сбоев до её включения или между наблюдениями. Не исправлять и не удалять строки истории. При отказе публикации сначала проверять текущую свежесть сводки и журнал службы. Событие появится после успешной записи изменившегося состояния.

### Проверка работающей службы

Для [однократной сверки первого часового цикла](S3_04_H2_COLLECTION_INTAKE_20261211.md#проверка-первого-часового-опроса) назначен отдельный запуск на 20 декабря 02:50 МСК. После этого времени прочитать `/var/lib/dota-h2-check/first-cycle.json` и журнал `journalctl -u dota-h2-first-cycle-check.service --no-pager -o cat`. Код 0 и `status=passed` подтверждают сверку цикла. При другом статусе проверить основной таймер и журнал источников. Пустое место вместо файла до назначенного времени означает, что проверка ещё не выполнялась. Эта однократная задача использует временное определение systemd. После перезагрузки VPS до её выполнения назначение нужно восстановить.

На VPS от имени администратора выполнить команды чтения без обращения к провайдерам.

```sh
systemctl is-enabled dota-h2-publications.timer
systemctl list-timers --all --no-pager dota-h2-publications.timer
systemctl show dota-h2-publications.service -p Result -p ExecMainStatus
cd /opt/dota-h2/current
runuser -u dota-schedule -- /opt/dota-dl30-runtime/bin/node tools/research/h2-vps/monitor.mjs status /var/lib/dota-h2
journalctl -u dota-h2-publications.service -n 15 --no-pager -o cat
```

Для таймера ожидаются `enabled` и следующее время запуска. Служба типа `oneshot` между запусками обычно имеет состояние `inactive`. Проверять `Result=success`, время `checkedAt` и `health` обоих турниров. Команда `status` сверяет SHA-256 последнего снимка. Событие `cached` сохраняет прежнюю метку времени. При `incomplete` проверить последний журнал и состояние источников, не повторять опрос вручную до окончания интервала.

Для приостановки по решению владельца выполнить `systemctl disable --now dota-h2-publications.timer` и дождаться завершения текущего опроса. Сохранить `/var/lib/dota-h2`. После устранения причины и проверки отчёта включить расписание командой `systemctl enable --now dota-h2-publications.timer`.

### Первая установка на свободном хосте

Перед первой установкой выполнить [проверку хоста](../tools/research/h2-vps/check-host.py) через доверенное SSH-подключение администратора с проверкой ключа сервера. В PowerShell переменная `$SshHost` должна содержать имя уже настроенного подключения.

```powershell
Get-Content -Raw -Encoding utf8 -LiteralPath tools/research/h2-vps/check-host.py | ssh.exe -T -o BatchMode=yes -o StrictHostKeyChecking=yes $SshHost 'python3 -I -B -'
```

Для продолжения нужны код 0 и `ready_for_replay`. [Результат 20 декабря](S3_04_H2_COLLECTION_INTAKE_20261211.md#готовность-хоста-linux). Скрипт проверяет метаданные файла PandaScore, часы, отсутствие предыдущей установки, запуск Node и Python от имени службы и права PostgreSQL. При `blocked` изучить `issues`. Если обнаружены файлы или службы H2, сверить их с действующей установкой и сохранить состояние. Права на квоты проверяются по столбцам. Доступ на вставку целых строк не требуется. Проверка не расходует квоты и не расшифровывает токен.

20 декабря выполнен [автономный повтор r3 на VPS](S3_04_H2_COLLECTION_INTAKE_20261211.md#автономный-повтор-r3-на-vps). Временный каталог удалён. При установке архив передан повторно и его SHA-256 сверен с [результатом проверки](evidence/h2-linux-replay-20261220.json). Для другого архива повторить проверку с его собственным списком файлов и контрольной суммой.

Перед установкой на Linux проверить следующие условия.

1. Сверить SHA-256 приватного архива с [записью сборки](S3_04_H2_COLLECTION_INTAKE_20261211.md#переносимый-пакет-наблюдения-h2) до распаковки. Распаковать в пустой каталог вне репозитория, оставить архив за его пределами. Из этого каталога выполнить `python3 -I -B tools/research/h2-vps/verify.py /opt/dota-dl30-runtime/bin/node`. Требуется Python 3.11+ и Node с поддержкой `--permission` (на ПК1 проверен 22.15.0). Ожидаются 17 файлов, два организатора, два повтора и `replay=unchanged`. При ошибке остановиться. При установке файлы пакета в `/opt/dota-h2/current` должны быть доступны на чтение пользователю `dota-schedule`. Состояние службы хранится отдельно в `/var/lib/dota-h2`.
2. Пользователь `dota-schedule` имеет доступ через локальный сокет к `dota_operations_stage` и таблицам квот `pandascore_request_quota` и `provider_quotas`. Токен PandaScore читается из системного файла учётных данных службы. Не копировать пользовательский `.env`. Вход в исследовательский реестр для этого опроса не нужен.
3. В `/etc/dota-h2/organizers` доступны для чтения проверенные пары файлов с окончаниями `.source` и `.review.json` для `fissure-2027-january` и `dreamleague-31`. Проверить хеши документов, владельца и часы. При первой установке для пустого каталога использовать пары из `organizers/` пакета. При обновлении сохранить более свежие проверенные версии. Неполную пару проверить вручную.
4. Проверить оба шаблона через `systemd-analyze verify` на целевом хосте. Перед регулярными запусками проверить один разрешённый запуск службы и состояние в журнале. Шаблон предусматривает первый опрос через пять минут после загрузки и следующий через час после завершения предыдущего.

Проверка использует общую блокировку H2 и действующие лимиты провайдеров. Повтор раньше чем через час возвращает `cached`. Для расписания запрашиваются этапы, затем только ещё не начавшиеся встречи подходящего издания. Сверка каталогов Valve, OpenDota и PandaScore нужна лишь при наличии однозначного кандидата DL31. Полный каталог используется до 24 часов. При ошибке получения каталога следующая попытка возможна при очередном опросе.

После установки каталог `/var/lib/dota-h2` содержит снимки `poll-<SHA>.json`, копии карточек, каталоги и атомарно обновляемый указатель `latest.sha256`. Для разбора ошибки сохранить каталог целиком. При ошибке хеша проверить целостность предыдущих снимков до повторного запуска.

## Сервис

Решение владельца2026-11-04: целевая площадка контейнерной проверки — отдельный Linux-хост. На текущем Windows-ПК продолжается native development. Адрес, доступ, private settings и доступность Docker на целевом хосте проверяются перед container smoke; отсутствие Docker на Windows не требует его установки здесь.

Ubuntu 24.04+, рекомендация 4 vCPU/8 GB/120 GB NVMe, Docker Compose. Сеть: только 80/443, SSH (ограничен владельцем). PostgreSQL и API — **только приватная сеть Docker**, без публикации портов. Шифрование TLS Caddy для домена `SITE_HOST`. S0-03 Auth реализован; production deployment остаётся заблокирован до реального Docker/CI/restore gate. Health публичен, продуктовые routes требуют owner session.

## First deploy (после прохода CI/Docker/restore gate)

Checkpoint2026-11-04: [production preflight](S4_03_V1_DEPLOYMENT_PREFLIGHT.md) проверяет согласованность env, Docker daemon и rendered services без вывода secrets. Локально production blocked: нет Docker и .env.production; container/remote CI не исполнялись. Windows frozen artifact требует отдельной проверки совместимости с Linux image. Фактический deploy не выполнялся.

Уточнение2026-11-03: [queue coverage](S4_01_V1_QUEUE_COVERAGE.md) исправил S4-SEC-03: текущий native verifier включает pg-boss и другие user schemas, отдельный78-entry working drill прошёл с queued data. Прежний65-entry evidence остаётся historical/public-only. До запуска восстановленных API/worker сессии должны быть отозваны и окружение проверено; сам native drill не запускает worker и удаляет только свою новую target DB. Реальный active-model/Docker/VPS release gate остаётся открытым.

1. Выполнить frozen install существующего registry lockfile, CI, тесты миграций, backup restore drill.
2. `cp .env.production.example .env.production`, заменить пароли/домен, задать постоянный AUTH_COOKIE_SECRET и при необходимости PANDASCORE_API_TOKEN; выполнить `pnpm preflight:production --json`. Не загружать development .env этой командой. WEB_ORIGIN должен быть HTTPS origin того же SITE_HOST, DATABASE_URL согласован с POSTGRES_* и host postgres:5432. Противоречащие exported variables блокируют проверку. --env-file выбирает другой private файл; secrets не выводятся. Проверка формата не подтверждает DNS/TLS или реальную provider authorization.
3. `docker compose --env-file .env.production -f compose.production.yaml config` проверить **локально** (не публиковать результат со значениями секретов).
4. Запустить `docker compose --env-file .env.production -f compose.production.yaml up -d --build` и проверить состояние контейнеров через `docker compose ... ps`. `https://SITE_HOST/health` проверяет процесс API, `https://SITE_HOST/ready` проверяет доступность основной БД. Compose проверяет `/ready` каждые 15 секунд и отмечает API как `unhealthy` после трёх ошибок подряд за пределами периода запуска. Код 503 в `/ready` отражает сбой текущей проверки, код 200 возвращается после первого успешного запроса.
5. Owner создаётся CLI: `docker compose --env-file .env.production -f compose.production.yaml run --rm api node apps/api/dist/modules/auth/owner-cli.js create` в интерактивном терминале; не seed-ить пароль миграцией. Аналогично `reset --login YOUR_LOGIN` отзывает все сессии. Задать случайный AUTH_COOKIE_SECRET >=32 символов и HTTPS WEB_ORIGIN; preflight проверяет оба условия.

### Общие источники в production Compose

| Параметр в `.env.production` | Кто получает | Назначение |
|---|---|---|
| `PANDASCORE_SHARED_DATABASE_URL` | API и worker | Первая страница расписания и общая квота PandaScore. После установки 113 API также проверяет [свежие страницы и заявки](#общие-снимки-расписания-и-заявок) до запроса по токену. |
| `RESEARCH_DATABASE_URL` | API | Чтение общего каталога, исследовательских отчётов и архивов истории. |
| `BO3_MONITOR_REGISTRY_URL` | Worker как `RESEARCH_DATABASE_URL` | Отдельное подключение фонового сбора BO3 к реестру. |
| `RANKED_PRACTICE_ENABLED` | API | Включает загрузку рейтинговой практики. Для STRATZ задайте `STRATZ_API_TOKEN`. |
| `OPENDOTA_API_KEY` и `OPENDOTA_*_BUDGET` | API и worker | Один ключ и одинаковые бюджеты для клиентов OpenDota, использующих общую квоту. |

Пустые адреса означают локальные источники по умолчанию. Загрузка рейтинговой практики по умолчанию выключена. Адреса общих БД должны быть доступны из контейнеров. Адрес `127.0.0.1` внутри контейнера указывает на сам контейнер. Preflight сверяет выбранные значения с отрисованной конфигурацией и выводит только результат проверки. [Шаблон окружения](../.env.production.example)

## Backup

Для текущего Windows/localhost окружения доступен отдельный [native PostgreSQL16 drill](S4_V1_BACKUP_RESTORE.md): `pnpm backup:verify --pg-bin .tools/pgsql/bin --bundle .tools/v1-frozen-runtime`. Он восстанавливает свежую копию только в новую временную базу, сверяет данные/bundles и отзывает сессии в копии. Это не исполнение Docker-скриптов ниже и не offsite backup.

Перед большим изменением БД и ежедневно: `BACKUP_DIR=/mounted/offsite/backup ./scripts/backup-postgres.sh`. Это **файл SQL** в gzip, проверить `gzip -t`, копировать вне VPS. Не хранить единственную копию на том же диске. Хранение/ротацию задаёт владелец по доступному объёму и срокам.

## Restore

Восстанавливать **только** в изолированную staging database/новый volume. Legacy `scripts/restore-postgres.sh` пока использует production env/default project, а RESTORE_ACK не проверяет target isolation. До S4-03/V1-staging-restore-guard этот helper не использовать как процедуру восстановления: он не доказывает безопасный target. Native `backup:verify` проверяет восстановление только в свою новую временную БД; это отдельный исполненный путь, не переключение рабочего сервиса.

## Upgrade / rollback

- Перед upgrade — SQL backup и фиксировать git commit/image tag.
- Применённые миграции `001–035` не редактировать; сверять ledger SHA и golden001–005. Следующий SQL после текущего checkpoint —036+. Миграция035 добавила только current role hints/cache/quota; [настройка](S2_01_ROLE_PROFILES.md), ROLE_PROFILES_ENABLED по умолчанию false. Миграция013 оставляет старые recorded_at=NULL: это ожидаемый отказ owner-cohort, а не повод backfill-ить время ввода.
- Не откатывать SQL физическим `DROP` без отдельного плана; менять приложение вперед-схемой.
- ML candidate не активируется автоматически; rollback model_version через registry с аудитом по контракту v4.

## Current deployment blockers

Registry lockfile и localhost V1 реализованы/проверены; прежний generation-status «аналитические API planned» больше не актуален. Docker и production env на этой машине отсутствуют. Image build/runtime/HTTPS/remote CI, staging restore guard, Linux artifact compatibility и реальные model/release/active-model restore gates остаются открытыми. Local PG16/Node и fake Docker tests не заменяют эти проверки.

## Импорт одной карты (S0-02)

Локально: `pnpm worker:dev`, отдельно `pnpm ingest:enqueue --match-id MATCH_ID`; одноразово — `pnpm ingest:once --match-id MATCH_ID`. В собранном worker используется `node dist/cli.js work`, очередь находится в собственной PostgreSQL schema `pgboss`. Общие minute/day/month budgets задаются переменными OPENDOTA_*_BUDGET. Не обнулять quota row ради обхода лимита.

Failed queue — `opendota-map-import-failed`; причина выдаётся безопасным code. При `completed` с `output.status=deferred` работа перенесена, а не импортирована: следовать `nextJobId`, оставить worker запущенным. После bounded retry/deferral budget проверить причину и enqueue вручную. Conflict требует разбора evidence; старые receipts, outcomes и frozen snapshots не редактировать. [Контракты и live evidence](S0_02_INGESTION.md).

## Автоматическое пополнение описательного архива

С 20 декабря работает отдельный [descriptive registry feed](DESCRIPTIVE_REGISTRY_FEED.md): 20 общих протоколов за цикл, только раскрытые ID, без игровых API. Таймер dota-descriptive-feed независим от таймера патчей; проверять feed-status.json и состояние службы. Подробные ограничения, права и остановка — в инструкции.
