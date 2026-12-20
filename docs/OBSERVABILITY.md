# Observability/monitoring spec (P1)

## OBS-01 · Экран состояния источников H2

20 декабря 2026 года доступен экран `/monitoring`, ссылка «Состояние источников» в личном кабинете владельца. Он показывает сохранённое состояние мониторинга FISSURE и DreamLeague 31. [Проверка с данными VPS](evidence/obs01-monitoring-live-20261220.json).

Время последнего опроса, последнего успешного опроса, следующего запуска и публикации сводки показано в UTC. Для каждого турнира отдельно видны результат опроса, состояние PandaScore и организатора, число этапов, встреч и пар. Ноль означает просмотренный пустой список. `Нет сведений` означает, что список ещё неизвестен.

Раздел обновляет чтение раз в минуту. Кнопка обновления перечитывает общий статус и не запускает сбор у игровых провайдеров. Свежесть публикации сводки и задержка основного опроса проверяются отдельно. После трёх минут без новой сводки появляется предупреждение. Опоздание последнего опроса больше чем на час и пять минут показывается отдельно, кроме штатно закрытого окна наблюдения.

### Данные и права

`GET /api/v1/monitoring` требует сессию владельца. Для другого типа аккаунта возвращается 403. В ответе нет строки подключения, содержимого исходных страниц, токенов или текста исключений. Отсутствие подключения, отсутствие валидной сводки и отказ чтения не заменяются зелёным статусом.

Издатель `dota-h2-status` на VPS читает файлы `/var/lib/dota-h2` и состояние systemd без сетевого доступа. Он публикует только сводку в `h2_monitor.status` операционной PostgreSQL. Основной мониторинг, квоты и модель не меняются. Таблица содержит текущее изменяемое состояние эксплуатации. Она отделена от неизменяемых исследовательских снимков.

API читает общую таблицу в транзакции только для чтения с лимитом запроса три секунды. Проверяются SHA-256, форма ответа и порядок часов. Параллельные чтения объединяются, ответ API кэшируется на десять секунд. При недоступной БД возвращается `unavailable`.

### Настройка

Для подключения API используется `MONITOR_DATABASE_URL`. Если оно не задано или пусто, используется существующее `PANDASCORE_SHARED_DATABASE_URL`. На ПК нужен обычный приватный туннель к операционной БД. Настройки источников и файл PandaScore в браузер не передаются.

[SQL операционной схемы](../tools/research/h2-vps/status.sql) выполняется отдельно в `dota_operations_stage` от имени `dota_operations_loader`. Исторические миграции приложения не изменялись. Роль `dota-schedule` имеет права публикации, существующие роли ПК1, ПК2 и операционной синхронизации получают чтение. [Издатель](../tools/research/h2-vps/publish-status.py), [служба](../tools/research/h2-vps/dota-h2-status.service), [таймер](../tools/research/h2-vps/dota-h2-status.timer).

### Проверки

Проверены настоящий API с отдельной тестовой PostgreSQL, обязательный вход и отказ зарезервированной роли user, свежая и устаревшая сводка, задержка опроса, закрытое окно, неверные часы и данные. Браузерный тест использует явно синтетические ответы. Отдельно существующий владелец вошёл в локальное приложение и открыл экран с настоящей сводкой VPS.

Первый запуск интеграционного теста пришёлся до сборки нового файла контракта, поэтому тесты не загрузились. После сборки прогон выполнен. В браузерном тесте область role=status уточнена до экрана мониторинга, чтобы не захватывать индикатор API в шапке.

Финально прошли пять интеграционных тестов API, один браузерный тест, 31 тест Python по H2, 11 проверок production preflight, проверка типов, сборка и 1 146 тестов пакетов. Тестовые БД удалены, PostgreSQL на порту 55534 остановлен. Рабочее приложение и его PostgreSQL оставлены включёнными.

Параметр MONITOR_DATABASE_URL передаётся в API через production Compose и проверяется preflight. Реальный запуск контейнеров этим прогоном не подтверждён.

## Structured JSON events

Logger для Fastify: Pino (`logger:true` in scaffold). Никаких token_hash, cookie, API_KEY, сырого user request payload, полных upstream headers в логах. ID корреляции в HTTP и ingest jobs.

S4-01 implemented: request `url` — только зарегистрированный route template (например `/api/v1/teams/:id`) или `[unmatched]`; raw path parameters/query не логируются. Ранние router rejects также получают безопасный request_rejected/code/status/request_id без исходного error.message/path. [Проверка и область покрытия](S4_01_V1_SECURITY_REVIEW.md).

Обязательные поля события: `event`, `request_id` или `job_id`, `source_provider`, `match_id`, `model_version`, `duration_ms`, `status`, `attempt` — только там, где применимо.

Метрики: 429/5xx per provider, ingestion lag, percent full 10-slot maps, drafts completeness, active patch coverage, job retries/dead letters, DB disk size, latest successful backup, model prediction count, prospective Brier by patch. Пороговые значения определять из реальной нагрузки, не выдумывать.

## Debug procedures

При первой неудачной проверке `/ready` API записывает событие `database_readiness_failed`. Следующая успешная проверка записывает `database_readiness_recovered`. Используйте время этих событий в журнале API для оценки периода недоступности между проверками. Подробности подключения в событиях отсутствуют.

1. Upstream outage → halt fetch, retain last good data, provider freshness warning.
2. Too many retries → manual inspect dead letter, never silently duplicate map/map label.
3. Model drift → disable promotion, retain champion or `unavailable` if out-of-domain.
4. Full disk → stop ingestion before PostgreSQL writes fail, verify external backups, reduce retained raw payloads (not facts).

**v7 содержит спецификацию, не настроенный Prometheus/Grafana** (для одного VPS преждевременно).
