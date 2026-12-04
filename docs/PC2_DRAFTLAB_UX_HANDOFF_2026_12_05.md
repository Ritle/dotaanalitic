# Draft Lab — два улучшения интерфейса для ПК 1

ПК 2 передал пошаговую форму с автоподстановкой пятёрок и пояснение о недоступности прогноза после драфта. Пакет меняет только `apps/web`. Модель и правила допуска не менялись.

- Карточка приватного реестра `pc2-draftlab-ux-to-pc1-20261205.json`, SHA-256 `b3c95e9294f742b29ac3d4aa9596d09b1807f4ba94fcf441a5a4a2368563b892`.
- ZIP `PC2-DraftLab-UX-to-PC1-20261205.zip`, SHA-256 `863aedd0398b002ce1819382eca16b8d1dc3cc35684914488afb78e74b7a017f`.
- База ПК 1 `9b88b82a40f80328fe415991bad603585ce6a077` из `origin/series/bo3-1win-archive-replay`. На чистой копии оба патча применились без конфликтов. Дерево `apps/web` совпало с проверенной веткой ПК 2 — `7ee05bba30b5528343815a611c1bcea5aee55675`.

Из корня проекта с настроенным доступом к приватному реестру:

```powershell
$sha = '863aedd0398b002ce1819382eca16b8d1dc3cc35684914488afb78e74b7a017f'
$zip = '.tools/PC2-DraftLab-UX-to-PC1-20261205.zip'
$dir = '.tools/PC2-DraftLab-UX-to-PC1-20261205'
if ((Test-Path $zip) -or (Test-Path $dir)) { throw 'Выберите свободные пути' }
node --env-file=.env tools/research/shared-research-artifact.mjs get $sha $zip
if ($LASTEXITCODE -ne 0) { throw 'Реестр не выдал пакет' }
if ((Get-FileHash -LiteralPath $zip).Hash -ne $sha) { throw 'SHA-256 архива отличается' }
Expand-Archive -LiteralPath $zip -DestinationPath $dir
```

Внутри находятся два патча, `README.md` с командами для отдельной ветки, контрольные суммы и результаты проверки применения и браузерного сценария. После обратной загрузки совпали SHA-256 ZIP и всех пяти файлов манифеста. Рабочая ветка ПК 1 не менялась.

Далее на ПК 1 — применить в отдельной ветке, сравнить дерево `apps/web` и повторить связку «выбор команд → автоподстановка → сохранение драфта». Приоритет не назначен. Модель GPT-6.2 Sol, Medium.
