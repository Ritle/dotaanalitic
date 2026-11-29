# S3-09 · Как проверить старт первой карты финала BO5

Время первой карты задаёт границу для проверки, какие сведения о финалистах были доступны до игры. Обработчик принимает ID издания и финала PandaScore. Для нового турнира добавьте в `tools/research/bo5-clock-scopes.json` проверенное соответствие издания, стадии и финала с лигой Valve, узлом финала и двумя входящими узлами сетки. Там же хранятся хэши исходного расписания и архивной сетки. Неоднозначное соответствие останавливает обработку.

| Издание и финал PandaScore | Первая карта Valve | Старт, МСК | Завершено в PandaScore / карт в Valve / строк OpenDota на момент выгрузки |
|---|---:|---|---|
| 1win Essence III · 11185 / 1793347 | 9095571488 | 18 ноября 2026, 19:00:56 | 4 / 3 / 3 |
| BLAST Slam IX · 11187 / 1816502 | 9110755125 | 29 ноября 2026, 18:19:34 | 1 / 1 / 1 |

Обработчик сверяет финал в сетке, порядок нативных карт, участников, интервал первой игры PandaScore и время старта и длительность в OpenDota. При недостатке сведений `review` сохраняет причину и пустую отсечку. `catalogue` принимает только подтверждённую первую карту, отклоняет конфликты и сохраняет предыдущий каталог побайтно при совпадении. Время получения каждого источника хранится отдельно. Вывод относится к первой карте. Для 1win требуется отдельная сверка четвёртой игры, прежде чем использовать полный список карт.

## Повтор из общего реестра

Из корня проекта с собранными workspace-пакетами и настроенным доступом к реестру выполните команды ниже. Для выходных файлов используйте свободные имена. После скачивания проверки работают локально.

```powershell
node --env-file=.env tools/research/shared-research-artifact.mjs get-report s309-generic-1win-evidence-v1.json .tools/replay-1win-input.json
node --env-file=.env tools/research/shared-research-artifact.mjs get-report s309-blast-ix-map-clock-input-r1.json .tools/replay-blast-input.json
node --env-file=.env tools/research/shared-research-artifact.mjs get-report s309-bo5-bound-map-clocks-r2.json .tools/replay-clocks-r2.json

node tools/research/bo5-final-clock.mjs review .tools/replay-1win.json 11185 1793347 .tools/replay-1win-input.json aa2deaa469cc827242dca462bd3ac4765fc5bdee85b27601e9ea8e7be7f4695c
node tools/research/bo5-final-clock.mjs review .tools/replay-blast.json 11187 1816502 .tools/replay-blast-input.json 5ce3ccc0b4d57f1eecd2f0f86bd6e457d03d89f3c8586eedb46b97e1f3f966a1
node tools/research/bo5-final-clock.mjs catalogue .tools/replay-clocks-checked.json 11185 1793347 .tools/replay-1win-input.json aa2deaa469cc827242dca462bd3ac4765fc5bdee85b27601e9ea8e7be7f4695c .tools/replay-clocks-r2.json f2aba0321a2a88b538cb5d180c53c74ee66f6814c9d10215525a383c299deca0
```

Ожидаемый SHA-256 результата 1win — `5014d9cbd14ed455dc7b680c77eea06cc23cdc65b9ebc7f18aadc65c1e7618f0` (`s309-final-clock-1win-r1.json` в реестре), BLAST — `3755cd1f102d989603e2346bfdf786371c14b91164ef4c7015095886da732f23` (`s309-final-clock-blast-r1.json`). Обе привязки уже есть в `r2`. Проверка каждой из них сохраняет хэш родительского файла и покрытие 32 из 41 финала.

## Новый сбор

```powershell
node --env-file=.env tools/research/bo5-final-clock.mjs capture .tools/new-final-input.json 11185 1793347
```

Последним аргументом можно передать архивный JSON Valve, совпадающий с хэшем в записи издания. При его отсутствии команда запрашивает сетку у Valve. Если PandaScore ещё не подтверждает завершение первой игры, команда сохраняет только снимок PandaScore. Для проверки 1win архивную сетку дополнили одним запросом к PandaScore и одним к OpenDota. Участники, позиции и начала игр совпали с прежней выгрузкой сетки PandaScore, а метаданные трёх нативных карт — с исторической выгрузкой OpenDota. Для BLAST хватило опубликованного снимка.

Запуск пока ручной. Следующий шаг — вызвать обработчик из фоновой очереди для зарегистрированных финалов и проверить повторную доставку задания.
