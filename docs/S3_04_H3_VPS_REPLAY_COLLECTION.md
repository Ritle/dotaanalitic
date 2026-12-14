# Сбор квитанций Draft Lab на VPS

Таймер `dota-h3-replay-collection.timer` запускает отдельную службу сбора каждую минуту. Она берёт утверждённые описания из `/etc/dota-h3-replay-collection/queue.d`, скачивает закреплённый архив из приватного реестра и запускает сборщик с указанным SHA-256 плана. Архивы переиспользуются по SHA-256, а каждая партия хранит свой кэш успешных записей. Служба воспроизведения готовых архивов работает по своему прежнему расписанию.

## Установка и регистрация

Скопируйте `run_h3_replay_collection_queue.py`, `run_h3_replay_queue.py` и каталог `h3-replay-collection-systemd` из `tools/research` на VPS. Вызовите `sudo bash h3-replay-collection-systemd/install.sh` из каталога с этими файлами. Установщик использует существующие Python 3.14 и Node, создаёт отдельного пользователя и даёт ему доступ только для чтения артефактов реестра через Unix-сокет PostgreSQL.

Соберите пакет командой `python -B tools/research/pack_h3_replay_collection.py --series 952377 --after 952582 --plan-sha256 <SHA-256 плана> <новый путь к архиву>` из рабочей копии с закреплёнными входами. Пакет включает исследовательский код, входы плана и имеющиеся квитанции этой партии. Опубликуйте архив через `shared-research-artifact.mjs put-large`. В описании задания укажите SHA-256 архива и его манифеста, SHA-256 плана, ID целевой серии и ID отчёта, после которого утверждён план. [Описание контрольного задания](evidence/h3-replay-vps-jobs/dreamleague25-952377-smoke.json)

Для регистрации скопируйте проверенный JSON на VPS. Служба видит файл после атомарной публикации. Пример для `dreamleague25-952377-smoke`.

```bash
set -e
job=dreamleague25-952377-smoke.json
inbox=/etc/dota-h3-replay-collection/queue.d
stage=$(sudo mktemp "$inbox/.job.XXXXXXXX")
trap 'sudo rm -f -- "$stage"' EXIT
sudo install -m 0640 -o root -g dota-h3-collection "$job" "$stage"
if sudo test -f "$inbox/$job"; then
    sudo cmp -- "$stage" "$inbox/$job"
else
    sudo ln -T -- "$stage" "$inbox/$job"
fi
```

Для новых обращений к STRATZ нужен ключ в `/etc/credstore.encrypted/dota-h3-replay-collection.stratz.env`. Служба получает расшифрованную запись как systemd credential `stratz.env`. В архивы и описания заданий ключ не добавляется. Контрольная партия с готовыми квитанциями STRATZ выполняется и с пустой записью.

## Отчёты и восстановление

```bash
systemctl list-timers dota-h3-replay-collection.timer --no-pager
sudo journalctl -u dota-h3-replay-collection.service -n 25 --no-pager
sudo ls /var/lib/dota-h3-replay-collection/reports
```

Для партии `<batch>` готовый результат и его SHA-256 находятся в `/var/lib/dota-h3-replay-collection/reports/<batch>/report.json` и `completion.json`. Следующие срабатывания сверяют хеш и сохраняют отчёт. При `Retry-After` партия ждёт указанного срока, таймер может обработать другую. После трёх ошибок партия пропускается, пока оператор не устранит причину и не уберёт её запись из `failures`. Успешные квитанции остаются в кэше партии.

## Контрольный запуск 14 декабря 2026 года

Таймер сам запустил `dreamleague25-952377-smoke` в 23:08:15 МСК. VPS за 23 секунды собрал десять частей архива из реестра, получил одну отсутствующую запись OpenDota, переиспользовал квитанции Valve и STRATZ и сохранил результат `ready: true`. Покрытие обеих карт совпало с локальной проверкой. Повтор в 23:09 МСК сверил SHA-256 и сохранил исходные inode и время записи. SHA-256 серверного отчёта `b3ef5d8bf0600b0fa2ef716e8e0917c6a0be75670873fcdc2dd7326ed815add7`.

После отдельного согласия владельца ключ STRATZ сохранён в зашифрованном хранилище systemd. В 23:37:15 МСК таймер запустил `dreamleague25-952377-stratz-smoke`. VPS сделал один живой запрос к STRATZ за картой `8187668360`, получил HTTP 200 и в 23:37:37 сохранил результат `ready: true`. Квитанции OpenDota и Valve переиспользованы. Покрытие обеих карт совпало с первым контрольным отчётом. Повтор в 23:38 МСК сохранил исходные inode и время записи. SHA-256 нового отчёта `f8384376c9868ab3ebc103524e8cc1352b2c4d35e17f1e877c9fe7035fdca19c`. [Описание задания STRATZ](evidence/h3-replay-vps-jobs/dreamleague25-952377-stratz-smoke.json)
