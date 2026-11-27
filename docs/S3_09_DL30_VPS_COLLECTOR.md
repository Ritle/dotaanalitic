# Сбор DreamLeague 30 на VPS

Подготовлены системные таймеры Linux для существующего коллектора BO3. В окне с 2 декабря 03:00 до 8 декабря 03:00 МСК запланированы 432 опроса с шагом 20 минут. На 8 декабря 03:10 МСК назначен итоговый отчёт. Квитанции и отчёт хранятся в `/var/lib/dota-dl30`. [План наблюдения](S3_09_BO3_LIVE_TIMING.md)

Windows остаётся площадкой сбора. 27 ноября проверены задачи `DotaAnalytics-BO3-Timing-DL30` и `DotaAnalytics-BO3-Timing-DL30-Report`. Обе в состоянии `Ready`, время следующих запусков совпало с планом. VPS ответил по SSH с закреплённым ключом сервера, но отклонил вход `root` по имеющемуся ключу. Для установки нужен доступ администратора через SSH или консоль провайдера. Клиент общего реестра имеет доступ к PostgreSQL через туннель. [Подключение реестра](SHARED_RESEARCH_REGISTRY.md)

## Передача исходников

Архив `dl30-source-c4122eb.tar.gz` подготовлен на ПК1 в каталоге `.tools`. SHA-256 — `1b0487d7ff3eacf7fbf90a867f78ebd75f69f4be7ad9e56c0ac17598db38197b`. В нём лежат исходники, lockfile и четыре файла systemd. Архив можно передать через SCP после восстановления SSH-доступа или загрузить на VPS средствами провайдера. Если административный сеанс уже открыт в консоли провайдера, через него можно разрешить вход с ПК1, добавив существующий публичный ключ `.tools/research-vps-bootstrap-ed25519.pub` в `/root/.ssh/authorized_keys`.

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
