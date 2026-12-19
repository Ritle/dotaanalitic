# UX-01 · Приёмка журнала прогнозов на ПК1

20 декабря 2026 года ПК1 повторил проверки [отчёта ПК2](pc2-ux01-forecast-journal-r1.md) на базе `e645d7d7`. Из коммита `d72f05f4` перенесены только тест разных победителей карты и серии и отчёт ПК2. Остальные изменения ветки ПК2 в эту приёмку не входят.

## Проверенный объём

| Сценарий | Результат |
|---|---|
| Архивная карта | Различаются верный и неверный прогноз, ожидание проверки, отмена, исключение и смена источника. Метрики относятся к сохранённому отчёту. |
| Текущий журнал | Вероятность из синтетического ответа появляется без создания нового отчёта. Старые отчёты доступны отдельно. |
| Предматчевый BO3 | Проверены пустой список, сохранённая попытка без выданной вероятности, получение результата и история редакций. |
| Исследование BO3 | Победитель всей серии сверяется отдельно от победителя первой карты. Конфликт первой карты остаётся видимым до подтверждения. |
| Разные победители | Synthetic Alpha проигрывает первую карту, выигрывает BO3 2:1, журнал исследования показывает «Верно». Данные синтетические. |
| Условная оценка Live | Повтор после сетевой ошибки сохраняет одну запись. После перезагрузки видна сохранённая оценка. В `prediction_runs`, `v1_runtime_snapshots`, `v1_schedule_targets` и `scenarios` нет записей этого сценария. |

## Что не подтверждено

Контракт `SeriesForecastReadinessSchema` в `packages/contracts/src/series/forecast.ts` принимает только `status=unavailable` с пустыми вероятностями. Поэтому эта приёмка не подтверждает выдачу предматчевой вероятности BO3 и не разрешает активацию модели. Показ вероятности после реального допуска модели потребует отдельной сквозной проверки.

Данные браузерных тестов и ответов PandaScore/Valve синтетические. Реальные матчи и качество прогнозирования этим прогоном не проверялись. В проверенном объёме новых дефектов не обнаружено.

## Окружение и воспроизведение

Node 22.15.0, pnpm 10.19.0, PostgreSQL 16.15, Playwright 1.64.1, Microsoft Edge 159.0.4402.55. Отдельный кластер PostgreSQL расположен в `.tools/ux01-pgdata`, порт `127.0.0.1:55534`. Помощник тестов создаёт и удаляет отдельную БД для каждого сценария. В рабочую БД подключения не выполнялись.

Временный конфиг `.tools/ux01-playwright.config.ts` использует канал `msedge`, один поток, Vite 5179 и API 3151. Штатный конфиг Playwright сохранён. Логи и изображения находятся в `.tools` и не добавлены в Git.

Для воспроизведения содержимое временного конфига приведено ниже. Файл размещается в `.tools` корня рабочей копии. Нужен установленный Microsoft Edge.

```typescript
import {defineConfig,devices} from '../apps/web/node_modules/@playwright/test';
export default defineConfig({
  testDir:'../apps/web/tests/e2e',workers:1,fullyParallel:false,reporter:'list',
  outputDir:'./ux01-results',
  use:{baseURL:'http://127.0.0.1:5179',trace:'off',...devices['Desktop Chrome'],channel:'msedge'},
  projects:[{name:'chromium',use:{...devices['Desktop Chrome'],channel:'msedge'}}],
  webServer:{
    command:'pnpm --filter @dota/web dev --port 5179',url:'http://127.0.0.1:5179',
    env:{API_PROXY_TARGET:'http://127.0.0.1:3151'},reuseExistingServer:false,timeout:60000,
  },
});
```

```powershell
$env:DATABASE_URL='postgresql://postgres@127.0.0.1:55534/postgres'
$env:PANDASCORE_SHARED_DATABASE_URL=''
$env:RESEARCH_REGISTRY_URL=''
node apps/web/node_modules/@playwright/test/cli.js test -c .tools/ux01-playwright.config.ts forecast-verdict.spec.ts journal-current.spec.ts ux01-opposite-winners.spec.ts
node apps/web/node_modules/@playwright/test/cli.js test -c .tools/ux01-playwright.config.ts live-estimate.spec.ts --grep 'saves conditional result'
node node_modules/vitest/vitest.mjs run apps/api/tests/bo3-journal-maps.integration.test.ts --maxWorkers=1 --testTimeout=60000
```

Команды запускают тесты после установки зависимостей по зафиксированному файлу и сборки API. Для повторного прогона сначала запустить изолированный PostgreSQL и проверить свободные порты.

Фактически прошли пять браузерных тестов журнала, один браузерный тест Live и два интеграционных теста API. После них проверено отсутствие временных баз `codex_ingest_*`. Изолированный PostgreSQL остановлен.

Также прошли `pnpm install --offline --frozen-lockfile`, `pnpm typecheck`, `pnpm build`, 1 146 тестов пакетов через `pnpm --recursive --if-present --no-bail test --pool=threads --maxWorkers=2 --testTimeout=60000`, проверка относительных ссылок и 108 миграций. Сохранились предупреждения pnpm о пропущенных установочных скриптах, Vite о размере отдельных файлов и Playwright о настройках цвета вывода.
