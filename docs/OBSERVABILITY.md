# Observability/monitoring spec (P1)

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
