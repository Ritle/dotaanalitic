# Сбор DreamLeague 30 на VPS

Подготовлены системные таймеры Linux для существующего коллектора BO3. В окне с 2 декабря 03:00 до 8 декабря 03:00 МСК запланированы 432 опроса с шагом 20 минут. На 8 декабря 03:10 МСК назначен итоговый отчёт. Квитанции и отчёт хранятся в `/var/lib/dota-dl30`. [План наблюдения](S3_09_BO3_LIVE_TIMING.md)

27 ноября сбор перенесён на VPS Ubuntu 24.04. Обе службы прошли проверку systemd и завершили пробный запуск с кодом `0`. На VPS активны оба таймера с автозапуском. Следующий опрос назначен на 2 декабря 03:00 МСК, отчёт — на 8 декабря 03:10 МСК. Обе задачи Windows отключены. Часы VPS синхронизированы. Перезагрузка сервера с работающим исследовательским реестром не проводилась.

## Передача исходников

Исправленный архив `dl30-source-c4122eb-r2.tar.gz` передан через SCP и сверён на VPS. SHA-256 — `cc5f64b9ee832d50552228eea67f6c24997f29f1aa5c9dbfc45b06afc776a778`. Он включает исходники, lockfile, конфигурацию systemd и все локальные модули коллектора. На VPS отдельный Node.js 22.23.5 установлен в `/opt/dota-dl30-runtime`. Файлы `node-path.conf` в каталогах `/etc/systemd/system/dota-dl30-{poll,report}.service.d` добавляют этот Node.js в PATH двух служб.

После передачи проверьте SHA-256 командой `sha256sum dl30-source-c4122eb.tar.gz`, затем распакуйте архив в отдельный каталог `/opt/dota-dl30`. Если этот каталог уже существует и содержит файлы, сначала сверяйте его содержимое. Перед выполнением команд установки проверьте наличие всех четырёх файлов `dota-dl30-*` в `/opt/dota-dl30/tools/research/dl30-systemd`. Отсутствие файлов на этом шаге означает, что требуется завершить передачу и распаковку.

## Проверка Linux до переключения

Разместите зафиксированную ревизию в `/opt/dota-dl30`, используя отдельную рабочую копию. Под обычным пользователем выполните `pnpm install --frozen-lockfile` и `pnpm --filter @dota/ingestion... --if-present build`. Node.js должен быть доступен системной службе через `/usr/bin/env node`. Проверка до окна должна вернуть `not_started`. Используется существующий публичный источник Valve. Для этого сборщика не требуются файл `.env`, ключи провайдеров и PostgreSQL.

Администратор создаёт выделенного системного пользователя и одноимённую группу, если их ещё нет, затем копирует конфигурации. Дерево исходников должно быть читаемым для службы, изменение кода оставьте пользователю развёртывания. Таймеры на этапе проверки остаются выключенными.

```bash
getent passwd dota-dl30 >/dev/null || sudo useradd --system --user-group --shell /usr/sbin/nologin dota-dl30
sudo install -m 0644 /opt/dota-dl30/tools/research/dl30-systemd/dota-dl30-*.service /etc/systemd/system/
sudo install -m 0644 /opt/dota-dl30/tools/research/dl30-systemd/dota-dl30-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/dota-dl30-*.service /etc/systemd/system/dota-dl30-*.timer
systemd-analyze calendar --iterations=3 --base-time='2026-12-01 23:59:59 UTC' '2026-12-02..07 *:00,20,40:00 UTC'
sudo systemctl start dota-dl30-poll.service dota-dl30-report.service
sudo journalctl -u dota-dl30-poll.service -u dota-dl30-report.service --since today
```

В журнале ожидаются `not_started` и `not_due`. Если на сервере согласовано окно обслуживания, после перезагрузки повторите ручные проверки и убедитесь, что каталог состояния сохранился. Системный таймер опроса возобновляет работу на следующем слоте. Пропущенные слоты остаются пропусками. Таймер итогового отчёта может выполнить пропущенный запуск после включения сервера. [Семантика таймеров systemd](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html)

## Переключение до первого слота

После успешной проверки Linux отключите обе задачи Windows. Убедитесь, что они отключены, затем включите таймеры VPS и проверьте следующие даты запуска.

```powershell
Disable-ScheduledTask -TaskName DotaAnalytics-BO3-Timing-DL30
Disable-ScheduledTask -TaskName DotaAnalytics-BO3-Timing-DL30-Report
Get-ScheduledTask -TaskName 'DotaAnalytics-BO3-Timing-DL30*' | Select-Object TaskName,State
```

```bash
sudo systemctl enable --now dota-dl30-poll.timer dota-dl30-report.timer
systemctl list-timers --all 'dota-dl30-*'
```

Если проверка VPS не проходит до начала окна, отключите оба таймера VPS и оставьте обе задачи Windows включёнными. После появления квитанций перенос требует остановки исходного сборщика и проверки полного архива на принимающей стороне. У обоих процессов одна локальная резервация на слот, поэтому применение двух отдельных архивов одновременно приведёт к повторным запросам.

После закрытия окна заберите `/var/lib/dota-dl30/final.json` и каталог `receipts` из системной учётной записи с соответствующим доступом. Если финальный запуск завершился ошибкой, выполните `sudo systemctl start dota-dl30-report.service` снова и проверьте журнал. Существующий финальный файл сверяется с повторным расчётом. Сохраните итоговый SHA-256 и опубликуйте отчёт в общем реестре.
