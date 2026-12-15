# Аудит скилла `release`

Report language: ru

- Цель: `.claude/skills/release` (то же самое содержимое доступно через симлинк `.agents/skills` -> `../.claude/skills`; это не дубликат).
- Действие: Audit (только отчёт, файлы скилла не менялись).
- Уровень доказательств: Static — без живых запусков модели.
- Рубрика качества инструкций (`x9-agent-instructions`): applied.
- Судья по упрощениям: не запускался отдельно (батч-режим: критерии блокировки применяет QA оркестратора).

Объём: `SKILL.md` — 48 строк; `references/` — 3 файла, 69 строк (`checks.md` 39, `publishing.md` 23, `versioning.md` 7).

## Структурная проверка

```bash
python3 <x9-skill-creator>/scripts/validate.py --runtime claude --runtime codex <repo>/.claude/skills/release
```

Вывод: `PASS — 0 errors, 0 warning(s)`, код выхода `0`.

```bash
python3 <x9-skill-creator>/scripts/validate.py --runtime portable <repo>/.claude/skills/release
```

Вывод: `PASS — 0 errors, 0 warning(s)`, код выхода `0`.

Структурная проверка не доказывает срабатывание и поведение в рантайме.

## Проверка упомянутых команд, скриптов и путей

Всё, что называет скилл, существует в репозитории:

- `npm run release:prepare` -> `node scripts/prepare-release.mjs` (`package.json`); скрипт поддерживает `--next-version`, `--version`, `--mac-archive`, пишет в `outputs/release-v<version>/`, кладёт туда `com.xonika9.codex-deck.streamDeckPlugin`, `agent-deck-launcher-windows-v<version>.zip`, при macOS или переданном архиве `agent-deck-launcher-macos-v<version>.zip`, затем `finalizeReleaseDirectory` пишет `SHA256SUMS.txt` (LF) и запускает `scripts/audit-release.mjs` по каталогу.
- `release:prepare` запускает `lint`, `check:boundaries`, `check`, `test`, `validate`, `pack`. Отдельного `npm run check:version` нет, но скрипт сам сравнивает версию `package.json` и `static/manifest.json` (та же проверка, что в `scripts/check-version.mjs`), так что утверждение `checks.md:11` о полном наборе проверок из `CONTRIBUTING.md` выполняется по существу. Аудит артефактов (`npm run audit:release` из `CONTRIBUTING.md`/`TESTING.md`) покрыт вызовом `audit-release.mjs` внутри финализации.
- `--next-version` использует дату `Europe/Moscow` (`scripts/release-version.mjs`, `moscowDate`) и берёт локальные теги `git tag --list "v[0-9]*"` — поэтому указание `versioning.md:5` «After fetching public tags» нагружено и верно.
- `scripts/package-macos-release.sh`, `scripts/package-windows-release.ps1`, `static/manifest.json`, `CHANGELOG.md`, `package-lock.json` существуют; `outputs/` в `.gitignore`.
- `test/release-docs.test.ts` проверяет в `references/checks.md` ровно одну строку по регулярному выражению `/\(cd outputs\/release-vYY\.M\.D\.N && shasum -a 256 -c SHA256SUMS\.txt\)/`. Любая правка `checks.md` обязана сохранить эту строку дословно и затем прогнать этот тест (`AGENTS.md`).

## Срабатывание и границы

Без замечаний. `description` (286 символов вместе с `name`) начинается с отличительного намерения, содержит русские и английские фразы и near-miss. Статическая классификация: «подготовь релиз 26.12.15» -> срабатывает (Prepare); «обнови CHANGELOG и запушь» -> не срабатывает (исключено явно: changelog edit, push). Соседних скиллов в репозитории нет; `compound-engineering:ce-commit-push-pr` и `ce-commit` не пересекаются, потому что `release` явно исключает commit/push/PR.

## Рантайм и размещение

Без замечаний. Каноническое место — `.claude/skills/release`, Codex видит его через `.agents/skills`. Классификация: в Claude Code — `model-invoked` (нет `disable-model-invocation`), в Codex — `model-invoked` (нет `agents/openai.yaml`, политика по умолчанию). Ограничений рантайма в теле нет. Живые запуски в Claude Code и Codex в рамках Static не выполнялись.

## Граница владения

Без замечаний. Скилл — единственный владелец релизного процесса в репозитории, у него реальный путь вызова. Пересечения с `CONTRIBUTING.md` (раздел Versioning) и `README.md` (Build and release validation) согласованы между собой; это рабочие копии, а не противоречие.

## Степень свободы

- F3 (Minor): `publishing.md:6` — «rerun the checks whose output depends on the committed tree» не говорит, какие это проверки. Исполнитель вынужден гадать: либо ничего, либо полный `release:prepare` заново (который пересобирает артефакты и чекинги уже проверенного кандидата). См. таблицу.

Остальной процесс соразмерен: порядок публикации и восстановление прописаны потому, что это внешнее необратимое состояние; детерминированная работа уже вынесена в `scripts/prepare-release.mjs`.

## Полномочия и сохранность

- F1 (Important): `checks.md:3` велит запускать гейт «from the repository root», а `release:prepare` вызывает `npm run validate` и `npm run pack`, оба делают `build:release`, который очищает `dist/com.xonika9.codex-deck.sdPlugin` вместе с логами. `AGENTS.md` требует: если этот каталог прилинкован к живому плагину Stream Deck, сохранить нужную диагностику и гонять валидацию в изолированной копии. На этой машине каталог действительно прилинкован: `~/Library/Application Support/com.elgato.StreamDeck/Plugins/com.xonika9.codex-deck.sdPlugin -> .../agent-stream-deck/dist/com.xonika9.codex-deck.sdPlugin`. Скилл не упоминает этот случай, а шаг подготовки прямо ему противоречит.

Остальное в порядке: Prepare и Publish разделены, Publish требует явной просьбы, запрещены force-push, перенос тега, переписывание истории и откат чужих изменений; секреты и приватные артефакты исключены.

## Стоимость контекста и свежесть

- F2 (Minor, упрощение): `checks.md:37` — фраза про удаление iPhone в 2.0.0 и «validate absence from maintained entry points and release artifacts» написана под релиз 2.0.0 (`git blame`: 57f4f89, `chore(release): prepare v2.0.0`). Сейчас версии календарные, а запрещённые мобильные/relay-файлы уже ловит `audit-release.mjs` (`mobile-relay-server.json`, `mobile-local-pairing.svg` и др. в `forbiddenFiles`). Фраза грузится в каждом релизе, но не даёт проверяемого действия.

Волатильных фактов (модели, флаги CLI) нет; версии вычисляются командой.

## Прогрессивное раскрытие

Без замечаний. Все три reference-файла прямо достижимы из `SKILL.md`; `publishing.md` грузится только в Publish и при восстановлении, `checks.md` — при подготовке. Инварианты безопасности (без force-push, без переноса тега) стоят прямо в `SKILL.md`.

## Наблюдаемое завершение

Без замечаний. Prepare: совпадение версий, покрытие диффа заметками, ожидаемые артефакты с чексуммами, все проверки прошли. Publish: релиз на GitHub для точного коммита, все ассеты скачиваются с записанной чексуммой. Отчёт разделяет автоматические, live-app и физические проверки, как требует `AGENTS.md`.

## Поведенческие доказательства

Уровень Static: живые сценарии не запускались, поведенческие утверждения — `NOT_PROVEN`. Это объявленная граница, а не находка.

## Остановка и деградация

Без замечаний. Условия остановки названы конкретно (кандидат не отделяется от чужих изменений, не fast-forward `origin/main`, неоднозначный remote, версия уже существует, несовпадение при восстановлении, отсутствующий инструмент/артефакт). Восстановление после частичной публикации прописано по шагам.

## Ясность и вопросы

Без замечаний. Вопросов к пользователю скилл не предписывает, номер версии разрешён самим запросом на релиз.

## Таблица находок

| Скилл | Статус | Серьёзность | Область | Находка | Доказательство / влияние | Рекомендация | Решение | Полный отчёт |
|---|---|---|---|---|---|---|---|---|
| `release` | work remaining | Important | Полномочия и сохранность | F1 Гейт запускается в корне, хотя `release:prepare` очищает прилинкованный к живому плагину `dist` | `checks.md:3` против правила `AGENTS.md` про изолированную копию; `validate`/`pack` в `scripts/prepare-release.mjs` пересобирают `dist`; на машине `dist` прилинкован к Stream Deck -> теряются логи живого плагина, а сам плагин подменяется релизной сборкой | В `checks.md` перед блоком команд добавить: `release:prepare` rebuilds `dist/com.xonika9.codex-deck.sdPlugin` and clears its logs; when that directory is linked to the live Stream Deck plugin, save the diagnostics you need and run the gate in an isolated copy of the candidate per `AGENTS.md`, then use that copy's `outputs/release-vYY.M.D.N/` for inspection and publishing. Строку с `shasum -a 256 -c` не трогать | Fix recommended | `docs/skill-audits/2026-12-15/release.md` |
| `release` | work remaining | Minor | Степень свободы | F3 «rerun the checks whose output depends on the committed tree» не называет проверки | `publishing.md:6`; исполнитель либо пропустит, либо заново прогонит весь `release:prepare` и пересоберёт уже проверенные артефакты | Назвать конкретные команды после коммита (например, `git show --check HEAD` и `npm run check:version`) либо прямо написать, что артефакты из тех же байтов не пересобираются | Fix recommended | `docs/skill-audits/2026-12-15/release.md` |
| `release` | work remaining | Minor | Стоимость контекста | F2 Устаревшая заметка про удаление iPhone в 2.0.0 | `checks.md:37` (из коммита 57f4f89 для v2.0.0); не даёт проверяемого действия, отсутствие мобильных файлов уже проверяет `audit-release.mjs` | Удалить два последних предложения строки 37, оставить фразу про сборку macOS-архива на macOS | Fix recommended | `docs/skill-audits/2026-12-15/release.md` |

## Зачем эти изменения

- F1: релиз перестанет молча стирать логи и подменять код живого dev-плагина, и скилл перестанет спорить с `AGENTS.md`. Цена: публикация должна брать ассеты из каталога изолированной копии, это надо отразить в той же правке, чтобы шаг 5 `publishing.md` не искал их в основном дереве.
- F3: шаг после коммита станет однозначным — без лишней пересборки и без пропуска проверки.

## Что можно упростить

`SKILL.md` — 48 строк, остальная папка — 3 файла, 69 строк. Кандидат на упрощение один, около 1 строки (2 предложения).

1. F2
   - **Что сделать:** `[ужать]` `references/checks.md:37` — удалить предложения «The iPhone product and its source have been removed in 2.0.0. Do not require an iOS build for that deletion; validate absence from maintained entry points and release artifacts.», ~2 предложения.
   - **Почему лишнее:** это инструкция одного релиза 2.0.0; действия она не задаёт, а отсутствие мобильных артефактов уже проверяет `audit-release.mjs` внутри `release:prepare`.
   - **Что остаётся:** первое предложение строки про сборку macOS-архива на macOS.
   - **Риск:** минимальный; запрет на возврат iPhone-приложения живёт в `AGENTS.md`.

## Чек-лист судьи

1. Точны ли триггеры и near-miss? — Да: отличительное намерение впереди, явные исключения changelog/build/commit/push/PR.
2. Изолированы ли и свежи ли рантайм-специфичные факты? — Да: рантайм-специфичных полей нет; версия вычисляется командой.
3. Соответствует ли жёсткость хрупкости, нет ли лишней машинерии? — В основном да; строгий порядок оправдан только для внешней публикации. Недочёт: F3 (неоперационная формулировка), исправление — назвать команды.
4. Учтены ли полномочия, сохранность и секреты? — Нет, частично: Prepare/Publish и запреты на force-push/перенос тега есть, но гейт противоречит правилу `AGENTS.md` о прилинкованном `dist` (F1); исправление — см. таблицу.
5. Контекст экономен и раскрывается постепенно? — Да, кроме устаревшей строки (F2).
6. Done наблюдаем извне? — Да: релиз на GitHub, ассеты, чексуммы, коммит, тег.
7. Уровень доказательств указан, поведение прошло при поведенческом уровне? — Static указан; поведенческий уровень не выбран, поведение `NOT_PROVEN`.
8. Правила остановки и неоднозначности однозначны? — Да.
9. Вызов классифицирован отдельно для каждого рантайма? — Да: Claude Code и Codex — `model-invoked`; потребления другими скиллами нет.
10. Новый владелец соответствует границе владения, общий `user-only`-материал доступен? — Неприменимо: скилл не новый и не `user-only`, общего материала нет.
11. У каждого правила один канонический владелец без конфликтов? — Да: пересечения с `CONTRIBUTING.md` и `README.md` согласованы; конфликт только с `AGENTS.md` по F1, учтён там.
12. Применён ли `x9-agent-instructions`, не пересказывает ли скилл его? — Да, применён; скилл не пишет промпты для других агентов.

## Итог

- Статус: work remaining
- Решено здесь: нет — только аудит
- Нужно ваше решение: нет
- Осталось/отложено: поведенческие проверки (срабатывание в Claude Code и Codex, ход Prepare/Publish) не выполнялись на уровне Static — `NOT_PROVEN`; при правке `checks.md` прогнать `test/release-docs.test.ts` и сохранить строку `(cd outputs/release-vYY.M.D.N && shasum -a 256 -c SHA256SUMS.txt)`.
