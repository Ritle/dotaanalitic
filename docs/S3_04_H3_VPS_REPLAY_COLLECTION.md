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

## Партия DreamLeague 25 952663

Таймер запустил партию 14 декабря в 23:54:15 МСК. VPS сделал по три обращения к OpenDota, Valve и STRATZ. В 23:54:45 МСК он сохранил готовый отчёт с подтверждённым покрытием всех трёх карт. Следующий запуск в 23:55 МСК сохранил время записи и SHA-256 отчёта `034fb7d84a5b60ba3197a662014a8170b388936b53b4731ac267e9692a22d539`. [Утверждённое задание](evidence/h3-replay-vps-jobs/dreamleague25-952663.json)

Для автономного повтора нужен снимок входов из задания и архив с девятью квитанциями и отчётом из приватного реестра. SHA-256 архива квитанций `d4c3146d47511752bad47739c4f9e724513f66d5c25115b2565ef5f023f0ece4`. После распаковки в `.tools/h3-dreamleague25-952663-vps` запустите в корне снимка:

```bash
python -B tools/research/collect_h3_replay_batch.py collect --series 952663 --after 952377 --plan-sha256 2eb3a2275236da20bbd5e219f58bd2deed3dd4a9688eaf34548ba2b4adbf04d0 --cache-directory .tools/h3-dreamleague25-952663-vps --offline
```

Файл `collection-2eb3a2275236da20bbd5e219f58bd2deed3dd4a9688eaf34548ba2b4adbf04d0.json` должен совпасть с серверным `report.json` побайтно. [Отчёт покрытия и новые наблюдения](evidence/s3-04-h3-dreamleague25-6332-952663.json)

## Партия BLAST SLAM VI 1061873

Очередь поддерживает отчёт `h3-training-collection-report-v1` и прежний формат DreamLeague 25. Для BLAST сборщик закрепляет лигу 19099, сборку 6697, версию STRATZ 183 и хеш архивной квитанции OpenDota. Квитанция входит в снимок задания. Перед сетевым запросом Valve сверяются её хеш, ID карты и серии, лига, время, герои и убийства. STRATZ вызывается после совпадения сборки и проверки потенциального покрытия драфта. [Описание задания](evidence/h3-replay-vps-jobs/blast6-1061873.json)

Таймер запустил партию 15 декабря в 00:27:15 МСК. В 00:27:40 VPS записал `ready: false`: сборка 6697 совпала, но обе карты обработаны позже старта цели. Зафиксированы один запрос Valve, два STRATZ и переиспользованная квитанция OpenDota. Следующий запуск в 00:28 МСК сохранил время записи и SHA-256 `d13705cbcb339fe5934f35da15145d9bf2dc7fb107df78e000f6b405d65cd008`. [Пересчёт покрытия](evidence/s3-04-h3-blast6-6697-1061873.json)

Для автономного повтора скачайте снимок входов из описания задания и архив квитанций SHA-256 `6d52d0e786fa92c1edef17dff1325f46f345ea2523680c5191dd904ac060b2f0` из приватного реестра. Распакуйте квитанции в `.tools/h3-blast6-1061873-vps` в корне снимка. Команда воспроизводит серверный отчёт без сетевых обращений.

```bash
python -B tools/research/collect_h3_replay_batch.py collect --series 1061873 --after 952663 --plan-sha256 989fe6d586c9a42341897b6502f0e1d699928a846a5f742ab9fcf64d3e0e5636 --cache-directory .tools/h3-blast6-1061873-vps --offline
```

Для пересчёта учебного покрытия из ветки разработки с теми же входами выполните `python -B tools/research/review_h3_blast6_1061873.py verify .tools/h3-blast6-1061873-vps`.

## Партия ESL One Birmingham 1078602

Таймер запустил задание 15 декабря в 00:41:15 МСК. VPS подтвердил сборку 6726 на двух целевых картах и одной ранней карте, использовав три архивных адреса OpenDota. Две квитанции STRATZ проверены относительно старта первой карты серии. В 00:41:41 МСК сохранён отчёт `ready: false`, потому что вовремя обработан только один источник и его данных недостаточно для обоих драфтов. Повтор в 00:42 МСК сохранил время записи и SHA-256 `1e96e2f06588a4232dfdb780697d0959d982070b28c8240a74049a4738ec666d`. [Описание задания](evidence/h3-replay-vps-jobs/birmingham-1078602.json)

Для воспроизведения скачайте архив квитанций SHA-256 `1d2c7cb3ed6e07be4e78f8321b6911399a10237a87b42f1a69db4c1cd87851db` из приватного реестра и распакуйте в `.tools/h3-birmingham-1078602-vps` в корне снимка входов, указанного в задании. Команда из ветки разработки с теми же входами сверит отчёт VPS и пересчитает учебное покрытие:

```bash
python -B tools/research/review_h3_training_collection.py verify .tools/h3-birmingham-1078602-vps --series 1078602
```

## Партия ESL One Birmingham 1078668

Таймер запустил задание 15 декабря в 00:53:15 МСК. VPS подтвердил сборку 6726 на двух дополнительных реплеях и переиспользовал ранее проверенный источник `8742051676`. Для двух запросов STRATZ отсечкой стал старт первой карты, 24 марта в 22:45 МСК. Оба новых источника обработаны позже. Отчёт `ready: false` записан в 00:53:40 МСК. Следующий запуск в 00:54 МСК сохранил время записи и SHA-256 `da82efb111fdbc1bfeb49f2afa2ac8c01be1e69248bf925de104d43092a9f46e`. [Описание задания](evidence/h3-replay-vps-jobs/birmingham-1078668.json)

Скачайте архив квитанций SHA-256 `9e183c0f5676e537f579af6c4326049a2284a108cda51792794b607bcadb995f` из приватного реестра и распакуйте в `.tools/h3-birmingham-1078668-vps` в корне снимка входов, указанного в задании. Из ветки разработки с теми же входами выполните:

```bash
python -B tools/research/review_h3_training_collection.py verify .tools/h3-birmingham-1078668-vps --series 1078668
```

## Партия DreamLeague 25 951274

Все три адреса найдены в кэше OpenDota от E1 и в кэше повторного исторического сбора. SHA-256 исходных тел совпали с хешами исторического корпуса. Квитанции включены в снимок задания. Свежих обращений к OpenDota для этой партии не потребовалось. [Описание задания](evidence/h3-replay-vps-jobs/dreamleague25-951274.json)

Таймер запустил задание 15 декабря в 01:14:15 МСК. VPS подтвердил сборку 6327 по трём заголовкам Valve и получил две квитанции STRATZ с обработкой обоих источников до старта целевой карты. Отчёт `ready: true` сохранён в 01:14:40 МСК. Повтор в 01:15 МСК сохранил время записи и SHA-256 `b4f5f87e35f802747289b6de784ccdcb8dafa9bdeab91a66291b294218fd6ae9`. [Результат и покрытие](evidence/s3-04-h3-dreamleague25-6327-951274.json)

Архив квитанций из приватного реестра имеет SHA-256 `134a714b49c2a9085fb26b2be0344fd6b51cc97bfb0f3da49cbe76c9e683c701`. Распакуйте его в `.tools/h3-dreamleague25-951274-vps` в корне снимка входов, указанного в задании. Из ветки разработки с теми же входами выполните:

```bash
python -B tools/research/review_h3_training_collection.py verify .tools/h3-dreamleague25-951274-vps --series 951274
python -B tools/research/plan_h3_training_follow_up.py verify --after 951274 --archive-root ../dotaanalitic/.tools
```

## Партия DreamLeague Season 28 1065857

Таймер завершил задание 15 декабря в 01:42:38 МСК. Три адреса взяты из исходных квитанций OpenDota, хеши совпали с историческим корпусом. Valve подтвердил 6709 для первой карты серии и 6708 для двух ранних карт. Отчёт `ready: false`, SHA-256 `7eb664deca39fcb5234a65f2e35edc7f00a0d2f22fc2823a217a3b4bce96d1e8`. Повтор в 01:47 МСК сохранил хеш и время записи. [Описание задания](evidence/h3-replay-vps-jobs/dreamleague28-1065857.json)

Архив квитанций Valve вместе с отчётом и записью о завершении доступен в приватном реестре по SHA-256 `8825e66b95cb7e2bcce9606382e40fd9376dbee23b5ac540db07bc65bb2eefd2`. Распакуйте его в `.tools/h3-dreamleague28-1065857-vps` рядом с входами из зафиксированного снимка задания. [Разбор результата](S3_04_DRAFT_HERO_CONTEXT.md#проверка-dreamleague-season-28-1065857)

```powershell
python -B tools/research/review_h3_training_collection.py verify .tools/h3-dreamleague28-1065857-vps --series 1065857
python -B tools/research/plan_h3_training_follow_up.py verify --after 1065857 --archive-root ../dotaanalitic/.tools
```

## Партия DreamLeague Season 28 1065959

Таймер завершил задание 15 декабря в 01:56:42 МСК. Все четыре адреса восстановлены из закреплённых квитанций OpenDota. Четыре заголовка Valve подтвердили 6709, а STRATZ подтвердил обработку двух ранних карт до старта серии. Отчёт `ready: true`, SHA-256 `d2580dff6d51a155950d6c093fc08acc3e7b90f5646756a57914ec5b2e79512b`. Повтор в 01:58 МСК сохранил хеш и время записи. [Описание задания](evidence/h3-replay-vps-jobs/dreamleague28-1065959.json)

Архив квитанций Valve и STRATZ вместе с отчётом и записью о завершении доступен в приватном реестре по SHA-256 `272a450de676abf434ea48345fca3d090efe1a6c081080c571cfe3218b893b95`. Распакуйте его в `.tools/h3-dreamleague28-1065959-vps` рядом с входами из зафиксированного снимка задания. [Разбор результата](S3_04_DRAFT_HERO_CONTEXT.md#проверка-dreamleague-season-28-1065959)

```powershell
python -B tools/research/review_h3_training_collection.py verify .tools/h3-dreamleague28-1065959-vps --series 1065959
python -B tools/research/plan_h3_training_follow_up.py verify --after 1065959 --archive-root ../dotaanalitic/.tools
```

## Партия DreamLeague Season 28 1065903

Таймер завершил задание 15 декабря в 02:08:41 МСК. Три адреса восстановлены из закреплённых квитанций OpenDota. Valve подтвердил 6709 по трём новым заголовкам. Две квитанции STRATZ подтвердили, что обе дополнительные карты истории обработаны после старта серии. Отчёт `ready: false`, SHA-256 `6053a9f0ee5e54e1507fa29b56d5aa9936cde546a8260ac0625e975cbe52a38b`. Повтор в 02:10 МСК сохранил хеш и время записи. [Описание задания](evidence/h3-replay-vps-jobs/dreamleague28-1065903.json)

Архив квитанций Valve и STRATZ вместе с отчётом и записью о завершении доступен в приватном реестре по SHA-256 `bd7a0e502e161355005470712141cbc8dcc080391305a9f4aa4a79ae283cf0ad`. Распакуйте его в `.tools/h3-dreamleague28-1065903-vps` рядом с входами из зафиксированного снимка задания. [Разбор результата](S3_04_DRAFT_HERO_CONTEXT.md#проверка-dreamleague-season-28-1065903)

```powershell
python -B tools/research/review_h3_training_collection.py verify .tools/h3-dreamleague28-1065903-vps --series 1065903
python -B tools/research/plan_h3_training_follow_up.py verify --after 1065903 --archive-root ../dotaanalitic/.tools
```

## Автоматическое пополнение учебной выборки

Таймер `dota-h3-training-campaign.timer` обрабатывает одну серию за запуск. Для каждой кампании оператор один раз регистрирует зафиксированные профиль героев, исходный срез, турнир и бюджет. VPS сам выбирает следующую полную серию, проверяет реплеи и запрашивает STRATZ только для подходящей ранней истории. После автономного повтора VPS записывает решение и пересчитывает покрытие. ПК1 и ПК2 могут быть выключены.

В кампании `wallachia8-6772` участвует только открытая учебная часть PGL Wallachia Season 8. Бюджет — до 12 серий и 70 плановых проверок источников. Время готовности ранней истории сравнивается со стартом первой карты серии. Обработанные карты засчитываются только после проверки всех драфтов целой серии. [Политика кампании](evidence/h3-training-campaigns/wallachia8-6772.json) · [Закреплённое задание](evidence/h3-training-campaign-jobs/wallachia8-6772.json)

Состояние и исходные квитанции сохраняются в `/var/lib/dota-h3-training-campaign` между запусками. При ограничении провайдера сохраняется его срок ожидания. При сбое публикации VPS повторяет отправку готового отчёта, а затем выбирает следующую серию. После исчерпания кандидатов или бюджета кампания фиксирует итоговый статус. Для публикации учётная запись службы вызывает выделенную функцию PostgreSQL, которая принимает отчёты кампаний с ограниченным форматом и размером. [Документация PostgreSQL о правах функции](https://www.postgresql.org/docs/16/sql-createfunction.html#SQL-CREATEFUNCTION-SECURITY)

Первый снимок восстанавливается из архивов в `.tools/h3-wallachia8-6772` и исходных квитанций в локальном архиве OpenDota. Сборка профиля проверяет номера клиента и сервера, размер и CRC файла героев по индексу. [Манифест 6772](https://raw.githubusercontent.com/SteamTracking/GameTracking-Dota2/72e33206397a3dcac2a19f4c48c3a2c8e90eb892/game/dota/steam.inf) · [Ревизия ресурса героев](https://github.com/dotabuff/d2vpkr/tree/901343fd7b1bad9c2d26789818c59121d1fbff58/dota/scripts/npc)

```powershell
python -B tools/research/pack_h3_training_campaign.py --campaign wallachia8-6772 --archive-root ../dotaanalitic/.tools .tools/h3-wallachia8-6772-campaign.tar.gz
$report = ".tools/h3-coverage-wallachia8-6772-$([DateTimeOffset]::UtcNow.ToString('yyyyMMddTHHmmssfff')).json"
node --env-file=.env tools/research/shared-research-artifact.mjs get-report h3-coverage-wallachia8-6772.json $report
```

На VPS однократно запустите `install-campaign.sh` из каталога `h3-replay-collection-systemd`. Рядом нужен `run_h3_training_campaign_queue.py`. Публикуйте закреплённый JSON задания в `/etc/dota-h3-replay-collection/campaigns.d` атомарно, по той же схеме, что и отдельные задания. Права файла — `root:dota-h3-collection`, режим `0640`.

```bash
systemctl list-timers dota-h3-training-campaign.timer --no-pager
sudo journalctl -u dota-h3-training-campaign.service -n 25 --no-pager
```

### Проверка кампании 6772 на VPS

Архивы подтвердили профиль 127 героев, размер ресурса 909 462 байта и CRC32 `6000ac77`. Интервал поиска по ревизиям — с 17 апреля 2026 года 23:40:16 МСК до 21 апреля 02:32:58 МСК. В снимок включены 62 адреса реплеев из исходных квитанций OpenDota.

15 декабря в 02:34:21 МСК таймер закончил первую серию `1088700` и опубликовал 120 карт в 57 полных сериях. В 02:35:15 МСК он самостоятельно выбрал и завершил `1088822`. После второй публикации в учебной выборке было 123 карты в 58 полных сериях. Последнюю версию отчёта удалось получить из реестра по имени `h3-coverage-wallachia8-6772.json`. [Регистрация кампании и хеш снимка](evidence/h3-training-campaign-jobs/wallachia8-6772.json)

Кампания завершилась в **02:46:02 МСК** со статусом `exhausted`. Из 12 проверенных серий приняты семь, добавлены 18 карт. Итоговое покрытие **136 из 200 карт в 63 полных сериях**, строгое — 0. За кампанию проведены 39 проверок Valve и 21 проверка STRATZ с переиспользованием исходных квитанций OpenDota. Срабатывание в 02:46:45 МСК завершилось без новой обработки. [Итоговый отчёт](evidence/s3-04-h3-wallachia8-6772-campaign-result.json)

На ПК1 все 12 решений воспроизведены автономно по архиву квитанций и закреплённому снимку. Архив проверен скачиванием из приватного реестра. SHA-256 архива `2584af17c48fd8cda83bdc31e4564bfce432def530007d581c4a72a4c7c38d78`, манифеста `1efcd9aeb8eafcb46910ad996b225bff05247fd556c1a0fa64083eb6885811bf`.
