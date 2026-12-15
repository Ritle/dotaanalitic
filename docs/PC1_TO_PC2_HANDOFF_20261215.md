# Передача Draft Lab на ПК2

15 декабря 2026 года ПК1 завершил автоматическую кампанию BLAST SLAM VI на сборке 6694. Таймер VPS принял пять серий. В учебной выборке **143 из 200 карт в 69 полных сериях**, из них ни одна пока не соответствует строгой независимой проверке. Все шесть решений воспроизведены из закреплённых входов и серверных квитанций. [Итог кампании](S3_04_H3_VPS_REPLAY_COLLECTION.md#кампания-6694-blast-slam-vi)

## Получение на ПК2

Используйте копию репозитория с рабочим подключением к приватному реестру. Карточка `pc1-to-pc2-h3-development-20261215-r1.json` содержит SHA-256 всех файлов. SHA самой карточки указан в [журнале передачи](https://github.com/Ritle/dotaanalitic/blob/coordination/active-work/docs/PARALLEL_WORK_LOG.md). База Git-пакета `49ec09f5e05acb96e5b84ae677c220f2e715a308` уже принята ПК2 в предыдущей передаче.

```powershell
$transfer = New-Item -ItemType Directory -Force -Path .tools/h3-transfer-20261215
$cardPath = Join-Path $transfer.FullName 'pc1-to-pc2-h3-development-20261215-r1.json'
node --env-file=.env tools/research/shared-research-artifact.mjs get-report pc1-to-pc2-h3-development-20261215-r1.json $cardPath
if ($LASTEXITCODE -ne 0) { throw 'Не удалось скачать карточку' }
Get-FileHash -LiteralPath $cardPath
# Сверить SHA-256 карточки с журналом передачи.
$card = Get-Content -Raw -Encoding utf8 -LiteralPath $cardPath | ConvertFrom-Json

function Get-TransferFile($part, $name) {
    $path = Join-Path $transfer.FullName $name
    node --env-file=.env tools/research/shared-research-artifact.mjs $part.getCommand $part.registrySha256 $path | Out-Host
    if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $path).Hash -ne $part.sha256) {
        throw "Ошибка получения или сверки $name"
    }
    return $path
}

$bundle = Get-TransferFile $card.code 'code.bundle'
$inputs = Get-TransferFile $card.inputs 'inputs.tar.gz'
$evidence = Get-TransferFile $card.evidence 'evidence.tar.gz'
$verifier = Get-TransferFile $card.verifier 'verify-campaign.py'

git bundle verify $bundle
if ($LASTEXITCODE -ne 0) { throw 'Нет базы Git-пакета или пакет повреждён' }
git fetch $bundle refs/heads/pc1/h3-20261214:refs/heads/pc2/h3-20261215-intake
if ($LASTEXITCODE -ne 0 -or (git rev-parse pc2/h3-20261215-intake) -ne $card.head) {
    throw 'Вершина передачи отличается'
}

$target = Join-Path (Split-Path (Get-Location).Path -Parent) 'pc2-h3-20261215-intake'
git worktree add $target pc2/h3-20261215-intake
if ($LASTEXITCODE -ne 0) { throw 'Не удалось создать worktree для приёмки' }
$snapshot = New-Item -ItemType Directory -Path (Join-Path $transfer.FullName 'snapshot')
tar -xzf $inputs -C $snapshot.FullName
if ($LASTEXITCODE -ne 0) { throw 'Не удалось распаковать снимок входов' }
$receipts = New-Item -ItemType Directory -Path (Join-Path $transfer.FullName 'evidence')
tar -xzf $evidence -C $receipts.FullName
if ($LASTEXITCODE -ne 0) { throw 'Не удалось распаковать квитанции' }
Push-Location -LiteralPath $snapshot.FullName
try {
    python -B $verifier $receipts.FullName
    if ($LASTEXITCODE -ne 0) { throw 'Автономный повтор завершился ошибкой' }
} finally {
    Pop-Location
}
Copy-Item -LiteralPath (Join-Path $snapshot.FullName '.tools') -Destination $target -Recurse
```

Автономный повтор в Python 3.14 должен вернуть `exhausted`, 143 карты и 69 полных серий. После сверки добавьте в журнал отметку о приёме, SHA вершины, рабочую ветку ПК2 и результат повтора.

## Следующая задача ПК2

Продолжить S3-04/H3 на сборке **6714 DreamLeague Season 28**. Унаследовать отчёт `blast6-6694` с SHA-256 `0e90935b0417e677cdc6912ee660a0aee0ceba919a56fa48a712452ccd2302f5`. Журналы ревизий для 6714 уже в снимке в `.tools/h3-dreamleague28-6715`. Восстановить профиль 6714 и пересчитать очередь по фактическим архивным границам. Предварительные кандидаты `1067120`, `1067405`, `1067597`, `1067829`, `1067901`, `1067962`. После сверки подготовить новое задание для действующего таймера VPS. [Манифест 6714](https://raw.githubusercontent.com/SteamTracking/GameTracking-Dota2/c610160159f0f8fe230bc9a3ceee91914582bf13/game/dota/steam.inf) · [Ресурс героев](https://raw.githubusercontent.com/dotabuff/d2vpkr/9a684b5fc9e3069a80b19eb41803f73264e25ed7/dota/scripts/npc/npc_heroes.txt) · [Правила регистрации](S3_04_H3_VPS_REPLAY_COLLECTION.md#автоматическое-пополнение-учебной-выборки)

Ожидаемый результат — итоговый отчёт новой кампании с пересчитанным покрытием целых серий. Рекомендуемая модель — GPT-6.2 Sol · High.
