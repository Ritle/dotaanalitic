# Итог разбора оставшихся источников защиты

ПК1, 27 декабря 2026 года. Проверены все13 оставшихся кандидатов прежнего
поиска. Назначение12 установлено по корневому формату и явной проекции метаданных.
Один документ без корневого формата остаётся unresolved. Это завершение
заявленного разбора, не доказательство полноты всех резервов обоих ПК.

[Квитанция](evidence/residual-protection-review-20261227.json) и
[повторяемый SQL](evidence/residual-protection-review-20261227.sql).
Проверены SHA13 тел; результаты, признаки, модели и содержимое протоколов
не извлекались. Транзакция REPEATABLE READ READ ONLY, записей VPS/API-запросов0.

## Что представляют собой документы

| Корневой формат | Число | Назначение и существенное ограничение |
| --- | ---: | --- |
| `h2-two-pc-registry-review-final-v1` | 1 | metadata_audit: старый сводный реестр; registrationAllowed, completeGlobalInventory и targetMembershipCompared=false |
| `blast-ix-stratz-registration-probe-v1` | 1 | source_diagnostic: HTTP200, но поле league=null; HTTP-успех не подтверждает регистрацию |
| `blast-ix-valve-registration-probe-v1` | 1 | source_diagnostic: проба состава, registeredPlayerRows=0; не доказательство отсутствия участников сегодня |
| `h3-pc2-ewc-early-reserve-readiness-v1` | 1 | source_diagnostic: готовность ретроспективной калибровки, deployable/scoringPerformed/trainingPerformed/targetOutcomesIncluded=false, calibrationMapsAdded=0 |
| `post-draft-registration-proposal-inventory-v1` | 2 | registration_input_review: два readOnly-снимка входной истории14ноября, не регистрационные квитанции |
| `conditional-registration-preflight-probe-v1` | 2 | source_diagnostic: пробы15ноября, registrationPerformed=false; полнота league endpoint не доказана |
| `dl30-swiss-pc2-registration-preflight-v1` | 1 | registration_input_review: stage и receiptReview unavailable, binding=null; регистрация/сбор/активация запрещены в старом отчёте |
| `dl30-pc2-swiss-registration-input-rehearsal-v1` | 1 | source_diagnostic: реальная стадия unavailable, тестовая syntheticOnly=true; обе registrationPerformed=false |
| `wallachia-archive-return-and-cohort-v1` | 1 | registration_input_review: registered=false, targetSeriesScored=0, globalInventoryComplete=false; две удерживаемые серии проверены отдельно |
| `pc2-unrevealed-cohort-104-rehearsal-v1` | 1 | metadata_audit: synthetic_postgresql_rehearsal, realTargetsUsed=false, workingDatabaseChanged/sharedRegistrySchemaChanged=false |
| Корневой format отсутствует, SHA `a1e89535…de9b0` | 1 | unresolved: корень содержит bundle/artifact/schedule, в bundle есть cohort/features/labels. Вложенный формат не является форматом всего документа |

Полные SHA, размеры, время хранения, типы полей и записанные флаги сохранены
в квитанции. Старые статусы не выдаются за сегодняшнее состояние сервиса.
Документ без формата не разбирался на признаки или метки; для него не добавлен
ни общий alias, ни исключение по имени/хешу. Он не служит основанием допуска.

## Упомянутые серии не потеряны

| Series ID из источника | Записанное назначение | Текущая проверка |
| --- | --- | --- |
| `1118153`, `1118447` | excluded_as_previously_exposed в EWC readiness | Обе есть в нынешнем exposure; в protectedSeries проекта bootstrap их нет. Это раскрытые исследовательские данные, не доказательство нового независимого резерва |
| `955857`, `969246` | heldReadySeries в Wallachia | Обе есть и в нынешнем exposure, и в protectedSeries неактивного bootstrap. Резерв не снят |

Флаг registered=false сам по себе не отменяет удержание серии. Проверка
идентификаторов не пересчитывает качество моделей и не разрешает импорт карт.
Exposure и защитный проект не изменены; противоречивое старое название
«held» не разрешается выбором удобного статуса.

## Что действительно остаётся до автоматического допуска

1. **Подтвердить полноту переноса действующих резервов.** Новый проход охватил
   найденные67 кандидатов, а не все возможные локальные файлы. Аудит ПК2 ещё
   не получен; два прежних точных источника из [проверки19декабря](HISTORY_PROTECTION_PEER_AUDIT_REVIEW.md)
   пока не найдены. Старые подвыборки нельзя восстанавливать подбором под счётчики.
   Неопределённые области сохраняют защиту. Единственный unversioned-документ
   не превращается в «новый активный резерв», но не даёт разрешения на выпуск.
2. **Закрепить центральный порядок новых регистраций.** Новые резервы не должны
   появляться только в локальной БД после общей сверки. Нужен проверенный путь
   записи и конфликтов с публикацией истории; классификация документов не
   заменяет этот механизм.
3. **Установить и проверить механизм на VPS.** Текущая read-only проверка:
   53 exposure-ревизии, claims/receipts/policy_head/admissions отсутствуют.
   Локально реализованный core не равен развёрнутому сервису. Нужны backup/restore,
   права и версия policy с доказательствами, затем контролируемая приёмка.
4. **Проверить выпуск конкретной обычной серии.** Актуальная принадлежность
   карт к целой серии, preview с текущими ревизиями, атомарная квитанция/exposure,
   получение feed и выпуск из intake. Защищённая/неизвестная серия должна
   остаться закрытой; только затем включается периодический publisher.

Это итоговый список оставшихся этапов, а не13 новых ручных поручений владельцу.
Накопление закрытых протоколов и допуск их в историю — разные процессы.
Этот аудит не проверял сегодняшнее выполнение intake-таймера и не менял его.

Следующий доступный срез ПК1: центральный порядок новых регистраций —
проверить существующие writers и подготовить единый контракт с локальными
проверками конфликтов с admission. Развёртывание и изменение рабочих резервов
не входят в этот срез. Его можно делать, пока ПК2 недоступен. GPT-6 / High.
