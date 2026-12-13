# Передача Draft Lab с ПК1 на ПК2

13 декабря 2026 года. ПК2 принимает исследовательскую разработку S3-04/H3. Карточка `pc1-to-pc2-h3-development-20261213-r1.json` в приватном реестре содержит SHA-256 пакета Git, архива входов и последнего отчёта. База пакета — вершина, которую ПК2 уже принял, `35b46c306347c48655db7fc58881fc76dcd18031`. Вершина новой передачи указана в карточке и в [общем журнале](https://github.com/Ritle/dotaanalitic/blob/coordination/active-work/docs/PARALLEL_WORK_LOG.md).

После сверки BLAST SLAM VI подтверждены 60 отдельных карт разработки, из них 53 в 23 полных сериях. До порога 200 карт осталось 147. Строгому протоколу независимой проверки в этом корпусе соответствуют 0 карт. Эта очередь относится к ретроспективной разработке H3. [Последний отчёт](S3_04_DRAFT_HERO_CONTEXT.md#три-bo1-blast-slam-vi-на-сборке-6697)

## Получение и приёмка

В копии с настроенным приватным реестром скачайте карточку и два файла. Архив содержит 69 закреплённых входов. Его SHA-256 `e0153b32e514eaf2dab609cc665b99b5501467303498b66506bb8cdc3112868e`. Команда `get-large` использует SHA-256 манифеста `f8a5c6a59db7f92f2306c68cfe40552737564a25d70a6c6794ea1253132cff8e`.

```powershell
$cardPath = '.tools/pc1-to-pc2-h3-development-20261213-r1.json'
node --env-file=.env tools/research/shared-research-artifact.mjs get-report pc1-to-pc2-h3-development-20261213-r1.json $cardPath
$card = Get-Content -Raw -LiteralPath $cardPath | ConvertFrom-Json
$code = '.tools/pc1-to-pc2-h3-code-20261213-r1.bundle'
$inputs = '.tools/pc1-to-pc2-h3-replay-inputs-20261213-r1.zip'
node --env-file=.env tools/research/shared-research-artifact.mjs get $card.code.sha256 $code
node --env-file=.env tools/research/shared-research-artifact.mjs $card.inputs.getCommand $card.inputs.registrySha256 $inputs
if ((Get-FileHash -LiteralPath $inputs -Algorithm SHA256).Hash -ne $card.inputs.sha256) { throw 'Input archive SHA-256 differs' }
git bundle verify $code
git fetch $code refs/heads/pc1/h3-20261213:refs/heads/pc2/h3-20261213-intake
if ((git rev-parse pc2/h3-20261213-intake) -ne $card.head) { throw 'Unexpected Git head' }
git worktree add ../pc2-h3-20261213-intake pc2/h3-20261213-intake
Expand-Archive -LiteralPath $inputs -DestinationPath ../pc2-h3-20261213-intake
```

Из нового worktree запустите в Python 3.14 автономную проверку. Архив входит в пакет с отдельным манифестом SHA-256 для каждого файла. Ожидаются 53 карты в 23 полных сериях и две новые карты `8678941086`, `8679156367`. Запишите в общий журнал фактический SHA вершины, рабочую ветку ПК2 и результат повтора.

```powershell
python -B tools/research/review_h3_birmingham_6725_follow_up.py verify --batch blast6 --archive-root .tools/pc1-h3-provider-archive
```

## Следующая задача ПК2

Проверить три BO1 BLAST SLAM VI `1061851`, `1061871` и `1061873` из `nextBlast6Plan` последнего отчёта. Добавить пакет в `review_h3_birmingham_6725_follow_up.py`, закрепив отчёт, цепочку предыдущих наблюдений и отдельную папку квитанций. Для предполагаемой 6697 нужны три заголовка Valve (`8678464003`, `8679080712`, `8679084070`) и до двух ответов STRATZ (`8678464003`, `8679012467`). Обе отметки обработки должны предшествовать старту целевой карты. Пересчитать покрытие целых серий от 53 карт в 23 сериях и записать результат в журнал. [Последний отчёт JSON](evidence/s3-04-h3-blast6-6697-follow-up.json)

Рекомендуемая модель — GPT-6.2 Sol · High.
