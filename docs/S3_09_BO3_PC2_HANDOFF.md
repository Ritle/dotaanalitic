# Передача ПК2 · Предматчевые серии BO3 · 30 ноября 2026

ПК 2 завершил расчёт. Общий соперник найден у 78 из 128 серий. [Таблица, проверка и отчёт в реестре](S3_09_BO3_COMMON_OPPONENTS.md)

## С чего начать

Ветка передачи `origin/handoff/pc2-bo3-common-opponents` содержит код исследований до `adfdcb97bf180dbb63af099c3a79974725cff4d8` включительно. ПК2 берёт один пункт S3-09 по общим соперникам. Остальные направления предматчевых прогнозов координирует ПК1. Статус и ветку результата записываем в [общий журнал](PARALLEL_AGENT_WORKFLOW.md) в `origin/coordination/active-work`.

Из действующего клона на ПК2 запустите PowerShell. Оставьте открытым обычный туннель ПК2 к реестру. Для первого запуска используйте свободное имя ветки и папки. Для продолжения откройте уже созданную рабочую папку.

```powershell
$project = (git rev-parse --show-toplevel).Trim()
Set-Location -LiteralPath $project
$registryEnv = Join-Path $project '.env'
git fetch origin handoff/pc2-bo3-common-opponents
if ($LASTEXITCODE) { throw 'Не удалось получить ветку передачи' }
git worktree add -b pc2/bo3-common-opponents ../bo3-common-opponents FETCH_HEAD
if ($LASTEXITCODE) { throw 'Проверьте git worktree list' }
Set-Location ../bo3-common-opponents
corepack pnpm install --frozen-lockfile
if ($LASTEXITCODE) { throw 'Не удалось установить зависимости' }
```

## Получение данных и проверка

Понадобятся Node.js 22+ и доступ ПК2 к приватному исследовательскому реестру. В новом окне PowerShell задайте `$registryEnv` путём к существующему `.env` ПК2. Команды ниже выполняются из новой рабочей папки. Для каждого запуска создаётся свой каталог результатов.

```powershell
$run = New-Item -ItemType Directory -Force -Path (Join-Path '.tools' ([guid]::NewGuid().ToString()))
$history = Join-Path $run.FullName 'history.json'
$decisions = Join-Path $run.FullName 'decisions.json'
$control = Join-Path $run.FullName 'rematches.json'
node "--env-file=$registryEnv" tools/research/shared-research-artifact.mjs get-report s3-09-series-five-history.json $history
if ($LASTEXITCODE -or (Get-FileHash $history).Hash -ne 'd303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f') { throw 'Проверьте историю пятёрок' }
node "--env-file=$registryEnv" tools/research/shared-research-artifact.mjs get-report s309-bo3-seven-decisions-r1.json $decisions
if ($LASTEXITCODE -or (Get-FileHash $decisions).Hash -ne '9a97454d5eb34f160a21ce1e81b6f06926c66e345bd2038033742ab6e210b7a1') { throw 'Проверьте сводку решений' }
node tools/research/bo3-rematch-coverage.mjs $history $control
if ($LASTEXITCODE -or (Get-FileHash $control).Hash -ne '8dced5f8f518145b7dd326aea316b09706df05aad3681eb852144e1e97bfc17d') { throw 'Контрольный расчёт расходится' }
```

Контроль воспроизводит **очные встречи** двух пятёрок. В замороженной истории они есть у 46 из 128 серий. Этот результат позволяет проверить установку до начала нового расчёта. Исходная история содержит 585 завершённых серий. Локальная БД матчей и обращения к игровым API для задачи не требуются. [Настройка реестра](SHARED_RESEARCH_REGISTRY.md) · [Решения по кандидатам](S3_09_BO3_CANDIDATE_DECISIONS.md)

## Первая задача ПК2

Для каждой из 128 целевых BO3 определить, есть ли в архиве третья пятёрка, против которой ранее играли обе стороны. Это проверка наличия материала для сравнения силы команд. Она даст число доступных наблюдений до решения, стоит ли исследовать этот признак.

- Цели брать из `rows` с `bestOf === 3`. DreamLeague Season 29 — 59 серий (19696), The International 2026 — 55 (19719), Esports World Cup 2026 — 14 (19785).
- Историю брать из `accepted`. Исключить все три целевых издания. Конец исторической серии должен быть строго раньше `cutoff` цели. Использовать точные ключи пяти аккаунтов из `keys`.
- Для A и B построить множества соперников и найти пересечение, исключив сами пятёрки A и B. Повторы встреч с одной пятёркой дают одного общего соперника. Сохранить ID подтверждающих исторических серий для каждой стороны.
- По турнирам и по всем целям вывести знаменатель, число серий хотя бы с одним общим соперником и число различных общих пятёрок. Нулевое покрытие означает отсутствие подтверждения в архиве. Когорта имеет статус `development_only`, составы восстановлены исторически.
- Проверить перестановку A/B, повтор одного соперника, замену игрока, совпадение времени с границей, исключённое издание и пустую историю. Для подсчёта нужны составы и времена, исходы целевых серий не используются.

Результат передать веткой с кодом, тестами и таблицей покрытия. Полный JSON опубликовать в приватном реестре через `publish-report`, проверить обратной загрузкой и записать в журнал имя, SHA-256, коммит и число покрытых серий из 128. Независимая выборка, обучение и активация модели остаются отдельными этапами плана. [История пятёрок](S3_09_SERIES_FIVE_HISTORY.md) · [План разработки](IMPLEMENTATION_PLAN.md)
