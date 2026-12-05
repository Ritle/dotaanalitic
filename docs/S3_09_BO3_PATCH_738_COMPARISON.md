# Ретроспективная проверка BO3 на патчах 7.37e и 7.38

Модель по пятёркам правильно выбрала победителя в 24 из 39 серий. Ранние 11 серий сыграны в пяти лигах, все 28 поздних — на DreamLeague 25. Различие между группами может зависеть от турниров и состава участников. Эта выборка пригодна для разбора ошибок. Допуск модели требует отдельной независимой проверки.

| Патч | Верно | Доля | Brier | Log loss |
| --- | ---: | ---: | ---: | ---: |
| 7.37e | 6/11 | 54,5% | 0,2375 | 0,6674 |
| 7.38 | 18/28 | 64,3% | 0,2186 | 0,6363 |
| Вместе | 24/39 | 61,5% | 0,2239 | 0,6451 |

Elo рассчитывался по игрокам на ранее завершённых картах. Пятёрки восстанавливали по первой карте серии. Для обеих групп использовали одну и ту же формулу вероятности победы в BO3. Пересчёт вероятности с карты на серию сохранил всех фаворитов и немного улучшил Brier (с 0,2271 до 0,2239) и log loss (с 0,6479 до 0,6451). Меньшее значение обеих метрик лучше.

В таблице A — команда, игравшая за Radiant на первой карте. Счёт дан в порядке A–B. Процент — вероятность победы указанного фаворита во всей серии. Для сопоставления использованы числовые ID команд. Названия взяты из архивов Valve и локального каталога и могут отличаться от названий на дату матча.

Самая уверенная ошибка — серия 952856. Модель дала Tundra Esports 86,9% против Team Liquid, а Liquid выиграла 2:0. Среди семи серий с вероятностью фаворита от 70% он победил пять раз. В 13 сериях с вероятностью ниже 60% фаворит победил пять раз.

| Серия | Патч | Команда A | Команда B | Фаворит | Вероятность | Счёт | Прогноз |
| --- | --- | --- | --- | --- | ---: | ---: | --- |
| 946734 | 7.37e | BETBOOM TEAM | Xtreme Gaming | Xtreme Gaming | 52,8% | 2:0 | Ошибка |
| 947009 | 7.37e | BETBOOM TEAM | Team Falcons | Team Falcons | 60,4% | 1:2 | Верно |
| 947761 | 7.37e | PERRO NEGRO | Looking for Org | Looking for Org | 69,8% | 1:2 | Верно |
| 948154 | 7.37e | Looking for Org | M80 | Looking for Org | 63,8% | 0:2 | Ошибка |
| 948756 | 7.37e | Night Pulse | OG | OG | 58,7% | 2:1 | Ошибка |
| 948921 | 7.37e | Looking for Org | M80 | Looking for Org | 63,8% | 2:1 | Верно |
| 949122 | 7.37e | OG | Nigma Galaxy | Nigma Galaxy | 59,3% | 0:2 | Верно |
| 949139 | 7.37e | Hokori | Wildcard | Wildcard | 59,6% | 0:2 | Верно |
| 949229 | 7.37e | M80 | Wildcard | Wildcard | 55,5% | 2:1 | Ошибка |
| 949290 | 7.37e | Yakult Brothers | Nigma Galaxy | Nigma Galaxy | 66,1% | 2:0 | Ошибка |
| 949465 | 7.37e | Looking for Org | M80 | Looking for Org | 63,8% | 2:0 | Верно |
| 951498 | 7.38 | Team Liquid | BETBOOM TEAM | BETBOOM TEAM | 65,6% | 1:2 | Верно |
| 951597 | 7.38 | Team Spirit | Tundra Esports | Tundra Esports | 63,2% | 0:2 | Верно |
| 951663 | 7.38 | HEROIC | Chimera Esports | Chimera Esports | 53,7% | 1:2 | Верно |
| 951800 | 7.38 | Team Spirit | BETBOOM TEAM | BETBOOM TEAM | 56,5% | 2:0 | Ошибка |
| 951866 | 7.38 | Team Liquid | Chimera Esports | Chimera Esports | 62,2% | 0:2 | Верно |
| 952017 | 7.38 | TEAM VISION | Tundra Esports | Tundra Esports | 76,4% | 2:1 | Ошибка |
| 952161 | 7.38 | Team Spirit | Chimera Esports | Team Spirit | 52,3% | 1:2 | Ошибка |
| 952273 | 7.38 | BETBOOM TEAM | Tundra Esports | Tundra Esports | 67,1% | 0:2 | Верно |
| 952377 | 7.38 | HEROIC | TEAM VISION | TEAM VISION | 64,7% | 0:2 | Верно |
| 952506 | 7.38 | BETBOOM TEAM | Chimera Esports | Chimera Esports | 64,3% | 1:2 | Верно |
| 952554 | 7.38 | Team Spirit | Team Falcons | Team Spirit | 50,5% | 2:0 | Верно |
| 952582 | 7.38 | TEAM VISION | Team Liquid | TEAM VISION | 76,3% | 2:0 | Верно |
| 952663 | 7.38 | Tundra Esports | HEROIC | Tundra Esports | 83,7% | 2:1 | Верно |
| 952776 | 7.38 | Chimera Esports | Team Falcons | Chimera Esports | 64,4% | 0:2 | Ошибка |
| 952804 | 7.38 | BETBOOM TEAM | TEAM VISION | TEAM VISION | 68,8% | 1:2 | Верно |
| 952856 | 7.38 | Tundra Esports | Team Liquid | Tundra Esports | 86,9% | 0:2 | Ошибка |
| 952910 | 7.38 | Team Spirit | HEROIC | Team Spirit | 74,2% | 2:0 | Верно |
| 953019 | 7.38 | Chimera Esports | Tundra Esports | Tundra Esports | 57,4% | 0:2 | Верно |
| 953044 | 7.38 | BETBOOM TEAM | Team Falcons | Team Falcons | 62,6% | 2:0 | Ошибка |
| 953101 | 7.38 | Team Spirit | TEAM VISION | Team Spirit | 50,8% | 0:2 | Ошибка |
| 953172 | 7.38 | HEROIC | Team Liquid | Team Liquid | 55,8% | 2:0 | Ошибка |
| 953266 | 7.38 | TEAM VISION | Chimera Esports | TEAM VISION | 71,6% | 2:0 | Верно |
| 953308 | 7.38 | Tundra Esports | Team Falcons | Tundra Esports | 69,2% | 2:0 | Верно |
| 953368 | 7.38 | Team Spirit | Team Liquid | Team Spirit | 76,8% | 2:1 | Верно |
| 953436 | 7.38 | BETBOOM TEAM | HEROIC | BETBOOM TEAM | 62,3% | 2:1 | Верно |
| 953894 | 7.38 | Team Spirit | Chimera Esports | Team Spirit | 64,4% | 2:1 | Верно |
| 953997 | 7.38 | TEAM VISION | Tundra Esports | TEAM VISION | 53,4% | 1:2 | Ошибка |
| 954165 | 7.38 | Team Spirit | TEAM VISION | TEAM VISION | 61,8% | 2:0 | Ошибка |

Расчёт воспроизводится по замороженным копиям истории ПК1 и ПК2. Для проверки нужны сохранённые архивы в .tools/pc2-bo3-h2-20261205 и пакет истории разработки. Из корня проекта после сборки выполните команды ниже. Обе проверки работают без запросов к провайдерам.

~~~sh
node tools/research/replay-bo3-738-history.mjs .tools/pc2-bo3-h2-20261205 panel-verify
node tools/research/evaluate-bo3-738-panel.mjs .tools/pc2-bo3-h2-20261205 verify
~~~

[Полные вероятности, ID, метрики по лигам и контрольные суммы](evidence/s3-09-bo3-738-series-metrics.json) · [Версии 94 карт](evidence/s3-09-bo3-738-map-versions.json)
