# Эталон: раскладка файлов и настройки

Этот файл — эталон раскладки файлов для разработчика.
Количество и имена веток, владельцы, префиксы определений и допустимые ссылки заданы
только в [модели владения](ownership.md). Изменение эталона под существующую
реализацию требует явного решения владельца RocKit; иначе исправляется реализация.

## Ветки

Нормативная модель — [ownership.md](ownership.md#ветки-и-количество). Ниже только
примеры состояния Git после настройки; они не вводят дополнительных типов веток.

Пример вывода у человека из команды test, личное только на компьютере:

```
$ git branch -vv
* my  3f2a1c9 Настройка RocKit
$ git config branch.my.pushRemote
no_push
$ git remote -v
origin  https://bitbucket.example/scm/rk/rockit.git (fetch)
origin  https://bitbucket.example/scm/rk/rockit.git (push)
```

Если человек выбрал «ещё в вашем репозитории»: есть remote mine и
branch.my.pushRemote=mine.

Если человек создал команду urmepk и отправка прошла:

```
$ git branch -vv
  team-urmepk 8b11d02 [origin/team-urmepk] Новая команда: URMEPK
* my          5c0e7aa Настройка RocKit
$ git ls-remote origin team-urmepk
8b11d02...  refs/heads/team-urmepk
```

## Дерево папки в ветке my после настройки и одного запуска

```
<корень>/
├── GIGACODE.md
├── README.md                      обзор и быстрый старт
├── ABOUT.md                       руководство разработчика
├── .gitignore
├── .gigacode/
│   ├── settings.json                ссылки $secret:…, значений доступа нет
│   ├── hooks/pre-push               исходник; копия ставится в .git/hooks/
│   ├── references/                  общие операционные инструкции агента
│   │   ├── interaction.md           случаи продолжения, изменений и отмены
│   │   ├── promotion.md             общая процедура двух переносов
│   │   └── result-presentation.md   показ списков и таблиц в чате
│   └── skills/
│       ├── rk-mentor/SKILL.md   консультация; знакомство в references/guide.md
│       ├── rk-init/SKILL.md     факты через setup-status; детали в references/
│       ├── rk-diagnose/SKILL.md
│       ├── rk-repair/SKILL.md
│       ├── rk-run-process/SKILL.md
│       ├── rk-run-action/SKILL.md
│       ├── rk-create-process/SKILL.md
│       ├── rk-create-action/SKILL.md
│       ├── rk-create-adapter/SKILL.md
│       ├── rk-install-local-mcp/SKILL.md
│       ├── rk-promote-changes-team/SKILL.md
│       └── rk-promote-changes-master/SKILL.md
├── processes/<имя>/                 имя определения — по ownership.md
│   ├── PROCESS.md                  точка входа и маршрут
│   ├── publication.json            свидетельство допуска required-определения, создаёт код
│   ├── config/<уровень>.json        значения объявленных params, в области владельца
│   ├── queries/, rules/            запросы и предметные вычисления, если нужны
│   ├── contracts/, templates/      схемы данных и инструкции оформления, если нужны
│   └── renderers/                  формирование и проверка точного текста, если нужны
├── actions/<имя>/ACTION.md          имя определения — по ownership.md
├── adapters/<имя>/ADAPTER.md
├── context/<master|team|my>/<тема>/CONTEXT.md          уровни master/team/my, без префиксов у тем
├── config/
│   ├── master/                      config.json (общие defaults) и README.md
│   ├── team/                        EXAMPLE.json и командный config.json
│   └── my/                          EXAMPLE.json и личный config.json
├── tools/
│   ├── kit.js                      единый CLI: --help / --json, skills, processes
│   └── lib/                        внутренние модули, не отдельные инструменты
│       ├── actions/                поддержка функций-экшенов
│       ├── config/                 загрузка и контракты настроек
│       ├── contracts/              проверка результатов и JSON-схем
│       ├── core/                   пути и Markdown
│       ├── entities/               сущности, контекст и зависимости
│       ├── runtime/                контроллер, восстановление файлов и история
│       ├── integrations/           граница вызова из GigaCode, без агентного цикла
│       ├── git/                    hooks и план переноса
│       └── validation/             структурный и предпусковой валидатор
├── tests/                          тестовый код, отдельно от рабочих инструментов
│   ├── actions/                    общие контракты и переиспользование экшенов
│   ├── processes/                  маршруты и sdd-stories-report/
│   ├── config/                     выбор подключений и перенос
│   ├── context/                    уровни контекста
│   ├── .gigacode/                  настройки агента
│   ├── outputs/                    имена результатов
│   └── tools/                      проверки инструментов
├── docs/                           общая архитектура и структура
│                                  инструкции и копируемые примеры — у владельцев сущностей
├── .history/                        в .gitignore
│   ├── runs.jsonl                   память помощника, не чистится
│   ├── rk-agent-improvement/        журнал и служебное состояние скилла по профилям GigaCode
│   └── cache/                       можно удалить в любой момент
└── outputs/                         в .gitignore; см. docs/architecture.md
```

Вымышленные данные лежат в файле `processes/<имя>/fixture.json`.
У каждой фикстуры должно быть соответствующее определение `processes/<имя>/PROCESS.md`.
Ресурсы экшена хранятся в `actions/<имя>/`; запросы, правила и оформление конкретного
сценария — в `processes/<имя>/`. Создавай только используемые подпапки.
В tests/ хранится только тестовый код; рабочие данные остаются у процессов и экшенов.

## .gitignore (обязательные строки)

```
outputs/
.history/
```

Также исключаются служебные файлы GigaCode и IDE; полный список — в `.gitignore`.

## Настройки клиента, подключений и команды

Поля, шаблоны и правила заполнения находятся рядом с владельцами:

- `GIGACODE.md` — правила агента, доступ и ссылки на секреты.
- `config/team/README.md` и `config/team/EXAMPLE.json` — подключения и значения по умолчанию.
- `config/team/EXAMPLE.json` — метаданные команды и общие подключения; `config/my/EXAMPLE.json` — личные настройки.
- `processes/<имя процесса>/config/<уровень>.json` — значения параметров одного процесса этого уровня; ближний уровень перебивает дальний.

## Коммиты настройки и нового процесса

Настройка и новый процесс — разные коммиты:

```
$ git log --oneline -3
a91d3e2 Новый процесс: my-stale-issues
5c0e7aa Настройка RocKit
<тег или коммит командной ветки>
$ git show --stat 5c0e7aa
 config/ | 2 +-
```

В коммите личной настройки — только config/my/config.json, processes/<имя>/config/my.json и согласованные личные
определения по модели владения. Если менять было
нечего, коммита настройки нет — это нормально.

Записи в git без описания из refs/notes/ai — служебные заметки GigaCode, они не
отправляются и не мешают.

## Защита отправки (pre-push)

```
$ git push origin my
Личную копию нельзя отправить в общий репозиторий.
error: failed to push some refs ...
$ git push mine my          # если человек выбрал свой репозиторий
... успешно
$ git push origin refs/notes/ai
Служебные заметки GigaCode не отправляются в общий репозиторий.
error: failed to push some refs ...
```

Нигде в скиллах и README нет git push --all, --mirror, --tags в общий репозиторий и
отправки refs/notes.

## Правила работы

- Защита устанавливается tools/lib/git/install-hooks.js и сохраняет прежний hook; не
  копируйте новый файл поверх пользовательского. Hook проверяет ref-обновления,
  а серверные ограничения веток настраиваются отдельно владельцем.
- Requires процесса содержит actions/processes (имена) и context/config (уровни).
  Внутренние файлы разрешаются владельцами. tools/lib/entities/entities.js возвращает точки входа,
  каталоги тем и готовые подключения; снимок файлов не означает чтение всего в модель.
- Контексты master/team/my подключаются уровнями; аргументы выбирают темы внутри них.
  Чужие уровни/команды не загружаются, тексты не сливаются по приоритету.
- Физический артефакт — .run/<NN>-<шаг>.<ext>, логическое имя сопоставляется через
  state.artifacts. Продолжение требует identity и хеши; подробности — [архитектура](architecture.md).
- Конфиг нужен только сетевому live. Transform/demo не требуют адресов или секретов.
- Данные и запросы переиспользуются по точной ссылке, не обязаны повторять имя процесса.

## Атомарность действий

Один экшен — одна законченная операция с фиксированными входами и одним именованным
результатом. Пагинация/батчи и проверка собственного выхода остаются внутри операции.
Границу функции задают операция, аргументы и результат. Число источников и вызовов
инструментов само по себе не требует новых экшенов. Процесс связывает нужные функции.
Валидатор проверяет форму входов/единственного выхода и доступность артефактов;
смысловую границу операции проверяет автор/ревьюер.

SDD 1.1: run-query → task-records; read-code-evidence → code-evidence;
evaluate-data с SDD-правилом процесса → report-data; compose-report → report-text;
prepare-mail-draft → mail-draft (необязательно). Контракт — processes/sdd-stories-report/reference.md.

Устройство CLI и группы внутренних модулей: [архитектура](architecture.md).

Одиночная локальная утилита: kit.js action, без процесса-обёртки. Исполнитель процесса:
kit.js run next/execute либо begin/save для работы модели. Формирование и проверка
предметного отчёта принадлежат renderers/ процесса, общий compose-report переиспользуется.

## Способности и общие references

В GigaCode CLI `/<имя-скилла>` открывает тот же `SKILL.md`, который агент выбирает
по обычной просьбе. Например, `/rk-init` соответствует `skills/rk-init/SKILL.md`
в `.gigacode/`.

Актуальные способности в `.gigacode/skills/` перечисляет `node tools/kit.js skills`.
Общие инварианты и продолжение поручения описаны в GIGACODE.md;
подробные случаи — [interaction.md](../.gigacode/references/interaction.md). Общая процедура двух переносов
находится в [promotion.md](../.gigacode/references/promotion.md), правила назначения — в соответствующих skills.
References одной способности хранятся рядом; рабочие данные процессов/Actions — у владельцев.
Общие операционные инструкции хранятся в .gigacode/references/, методики одной
способности — в .gigacode/skills/<skill>/references/. Это организационные каталоги,
не дополнительные Skills или источники автоматической загрузки. Условия чтения
задают GIGACODE.md и выбранный Skill. В docs/ остаются документация, архитектура
и контракты системы; они доступны и человеку, и агенту по задаче.

Каталог tools/lib/entities/process-catalog.js читает текущие метаданные без исполнения
runtime/branchRule. Владение и команда проверяются до выдачи закрытых записей. Это
помощь discovery, не замена проверки ссылок, публикации и готовности при запуске.
