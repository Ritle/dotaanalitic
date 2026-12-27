# Транзакционный допуск истории по проверенным связям

27 декабря 2026 · S2-01/history-access-binding-integration.

Локальная opt-in версия `tools/preparation/history-access/binding-admit.mjs`
подключает [контракт связей](HISTORY_ACCESS_CLAIM_BINDINGS.md) к PostgreSQL.
Существующие `admit.mjs`, политики, frozen writers и миграции не изменены.
Рабочие службы на неё не переключены; нового CLI или API-маршрута нет.

Продолжение: [контракт PandaScore проверен, прямой native ID не подтверждён](HISTORY_BINDING_PROVIDER_VALIDATION.md).
Допуск остаётся выключенным до появления пригодных свидетельств и отдельного rollout.

## Авторитетное состояние

Доверенный администратор отдельно устанавливает `binding-schema.sql` после
схем history-access и history-registration. Пустая установка не разрешает доступ.
Содержимое metadata-проекций и review хранится в неизменном `research_artifacts`.
Администратор выбирает review в `history_binding_review_head`, источники —
в `history_binding_source_heads`. Каждое изменение head получает новую UUID-ревизию
и время БД, включая возврат к прежнему SHA и удаление с повторным добавлением.

Admission LOGIN имеет только чтение policy/claims/artifacts/heads и добавление
exposure/собственных receipts. Он не может выбирать review, создавать свидетельства
или менять резервы. Роль регистрации отдельно добавляет cohort claims.
Доверенный администратор остаётся границей доверия: схема не доказывает истинность
утверждений провайдера и не защищает от подмены объектов суперпользователем.

`target` приходит из доверенной конфигурации развёртывания, отдельно от запроса
метаданных. Проверяются UUID реестра, фактический PostgreSQL system identifier,
database и настоящий LOGIN без SET ROLE, повышенных прав, членства, владения
public-объектами и DDL. Проверяются ограничения прав, immutable guards и ключи.
Произвольные поля с caller-supplied review/source pins во входе запрещены.

## Порядок транзакции

1. На выделенном соединении начинается READ COMMITTED; target и права проверяются
   на этом же соединении. Установлены lock timeout 3 секунды и statement timeout 15 секунд.
2. `lock_history_binding_registry()` сначала блокирует exposure в SHARE ROW EXCLUSIVE,
   затем claims/receipts/policy/review/source heads в SHARE. Обычный UPDATE head
   также ждёт эту блокировку; специальное поведение клиентского редактора не требуется.
3. Из БД читаются текущие heads, claims и exposure revisions. Context включает их
   SHA, поколения heads, metadata SHA, target и хеш исполняемых файлов.
4. При `commit:true` обязателен context прежнего preview. Любое несовпадение даёт
   `retry`, включая замену кандидатного membership. Новый commit не принимает
   старое решение без повторной проверки связей и часов.
5. Проверяется внутренний metadata-контракт. Неизвестные/устаревшие/противоречивые
   сведения удерживаются; неизменный pure preview сам по себе допуска не даёт.
6. Только `ready` создаёт exposure **для допущенных карт** и неизменную квитанцию
   `history-binding-admission-receipt-v1` в одной транзакции. Ошибка любой вставки
   откатывает обе записи. До COMMIT разрешения на чтение архива нет.

Квитанция хранит request SHA, target, manifest кода, policy/metadata/review SHA,
heads источников, binding scope, расширенные protected series и решение по группам.
Точный текст квитанции имеет проверяемый в SQL SHA; exposure ссылается на него.
`modelEligibilityGranted:false`: разрешение читать историю не является разрешением
обучения, независимой оценки или активации модели.

Первый commit меняет exposure revisions. Повтор со старым preview получает retry.
После нового preview тот же запрос возвращает already_recorded без второй записи.
Из idempotency key исключён только registry-before, который всё равно сравнивается
перед записью и сохраняется в исходной квитанции. Старые receipts v1 не переименовываются.

## Конкуренция и оставшиеся границы

- Если первым записывает регистратор, admission ждёт его COMMIT, замечает новые
  claims и требует новый preview/review scope.
- Если первым пишет admission, регистратор ждёт exposure и отвергает старую
  revision; новый запрос исключает уже раскрытую серию целиком.
- Изменение source head после проверки не проходит до атомарной записи admission.
  Оно применяется после COMMIT и делает прежний context устаревшим.
- SQL-блокировки сериализуют участвующие writers. Исключительность центрального
  пути требует отдельной установки прав; локальный модуль не отключает старые
  credentials и не исправляет неполный legacy inventory.

Следующая задача — **S2-01/history-binding-provider-validation**: проверить,
может ли доступный источник дать полную metadata-проекцию завершённой встречи
и явные game→Dota map ссылки, без открытия защищённых исходов. Если полей нет,
зафиксировать недостающие свидетельства и сохранять удержание. После этого отдельно
готовится установка с backup/restore, правами и проверенной полнотой policy.
Аудит локальных данных ПК2 остаётся открытым.

## Воспроизведение

Тесты используют только синтетические данные и временные БД на loopback PostgreSQL 16.
Они создают ограниченные LOGIN и требуют административное тестовое подключение
`TEST_DATABASE_URL` к базе с test/codex в имени. Это не production connection.

```powershell
node --test tools/preparation/history-access/binding-admit.integration.test.mjs tools/preparation/history-access/claim-bindings.test.mjs tools/preparation/history-registration/register.integration.test.mjs tools/preparation/history-access/registration-contract.integration.test.mjs tools/preparation/history-access/admit.integration.test.mjs tests/node/unrevealed-conditional-cohort.test.mjs tools/preparation/history-access/policy.test.mjs
```

Фактически: первый набор — 56 PASS (8 новых интеграционных + 48 прежних),
затем отрицательный тест отключённого stamp-trigger воспроизвёл пропущенную
проверку схемы. После исправления все 9 новых интеграционных тестов — PASS,
0 skipped/failed. Всего проверено 57 разных тестов. Исполнены локальные wrappers
`.tools/test-binding-admission-isolated.mjs` и
`.tools/test-binding-admission-only-isolated.mjs`: отдельный PostgreSQL 16,
настоящие ограниченные LOGIN, loopback; временные базы/роли удалены, серверы остановлены.
Проверены 122 migration checksums, синтаксис модулей и git diff.
Квитанция: [binding-admission-integration-20261227.json](evidence/binding-admission-integration-20261227.json).

Общий suite 1274 unit/typecheck/build/frozen install остаётся результатом
предыдущего 0501f8e6; здесь не повторялся. Изменены только отдельные opt-in
модули/SQL и документы; существующие runtime, миграции и зависимости неизменны.
На VPS не подключались, игровых API-запросов и чтений защищённых исходов не было.
