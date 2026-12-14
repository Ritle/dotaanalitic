# Очередь проверки реплеев Draft Lab на VPS

Таймер `dota-h3-replay-queue.timer` каждую минуту проверяет зарегистрированные партии. VPS читает архив из приватного реестра, сверяет SHA-256 каждой части и собранного файла, пересчитывает отчёт из сохранённых данных и сверяет его SHA-256. После штатной регистрации задания оба ПК можно выключить.

## Установка

Скопируйте на VPS `tools/research/run_h3_replay_queue.py` и соседний каталог `h3-replay-queue-systemd`. Из каталога с этими двумя элементами вызовите `sudo bash h3-replay-queue-systemd/install.sh`. Установщик использует Python 3.14 и системного пользователя из установленного пилота H3. Пользователь читает хранилище артефактов через Unix-сокет PostgreSQL с peer-аутентификацией.

## Добавление партии

Подготовьте архив со входами и исследовательским кодом, который поддерживает нужный `--batch` в `review_h3_birmingham_6725_follow_up.py`. В отдельной распаковке выполните `write` с исходными квитанциями и зафиксируйте SHA-256 полученного отчёта. Выложите входной архив с помощью `shared-research-artifact.mjs put-large`. Для архива до 16 МиБ подходит `put`, тогда укажите `null` в `manifestSha256`. [Команды приватного реестра](SHARED_RESEARCH_REGISTRY.md)

Сохраните описание с именем партии и расширением `.json`. Поле `archiveSha256` содержит SHA-256 архива, `manifestSha256` — SHA-256 манифеста из `put-large`, `reportSha256` — контрольную сумму ожидаемого отчёта. [Действующее задание DreamLeague 25](evidence/h3-replay-vps-jobs/dreamleague25-6312-tenth.json)

После проверки скачанного архива и его кода оператор регистрирует описание на VPS. Пример для `dreamleague25-6312-tenth` из каталога, куда уже скопирован JSON.

```bash
set -e
job=dreamleague25-6312-tenth.json
inbox=/etc/dota-h3-replay-queue/queue.d
stage=$(sudo mktemp "$inbox/.job.XXXXXXXX")
trap 'sudo rm -f -- "$stage"' EXIT
sudo install -m 0640 -o root -g dota-h3-replay "$job" "$stage"
if sudo test -f "$inbox/$job"; then
    sudo cmp -- "$stage" "$inbox/$job"
else
    sudo ln -T -- "$stage" "$inbox/$job"
fi
```

## Состояние партии

```bash
systemctl list-timers dota-h3-replay-queue.timer --no-pager
sudo journalctl -u dota-h3-replay-queue.service -n 25 --no-pager
sudo ls /var/lib/dota-h3-replay-queue
```

Готовый отчёт лежит в `/var/lib/dota-h3-replay-queue/s3-04-h3-<batch>.json`. Повторный запуск проверяет SHA-256 и сохраняет файл. После трёх ошибок последняя причина остаётся в `failures/<batch>.json`, очередь переходит к следующей партии. После исправления причины оператор может убрать соответствующую запись о сбое из `failures`, чтобы разрешить новый запуск.

Для этой очереди требуются готовые квитанции реплеев и STRATZ, если они нужны конкретной партии. У службы доступен Unix-сокет реестра, работа с внешними API требует отдельного сборщика. Отчёт относится к исследовательскому окну и не участвует в активации Draft Lab.

Подготовку квитанций для утверждённой партии 6332 можно запустить [одной командой на рабочей машине](S3_04_H3_REPLAY_COLLECTION.md) или [через отдельную очередь сбора на VPS](S3_04_H3_VPS_REPLAY_COLLECTION.md).

## Проверка 14 декабря 2026 года

Таймер запустил `dreamleague25-6312-tenth` в 20:51 МСК. VPS за 21 секунду скачал архив из реестра и воспроизвёл SHA-256 `16f6cb5e93c92ae99d3da366cab38038d9906f40a1f4d1bfa6ef41b41fc419af`. Результат содержит 108 карт в 51 полной серии. Следующее срабатывание в 20:52 повторно сверило хеш и сохранило inode и время записи отчёта. Архив предоставлен ПК2 в передаче DreamLeague 25.
