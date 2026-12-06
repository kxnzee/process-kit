---
name: my-cr-trust-probe
version: 1.0.0
area: test
status: действует
publication: required
description: Проверить переход от готового отчёта CR к тестовой записи
example: CRTEST-42
entry: report
requires:
  actions: [example, my-cr-comment]
  processes: []
  context: []
params:
  text: CRTEST-42. Требуются исправления. Не указаны email разработки и email сопровождения.
  rule: default
---

## Шаги

### report
- действие: example
- артефакт: cr-report
- следующий: review

### review
- decision: user
- branch:
  - когда: записать результат в тестовую Jira → goto: apply-outcome
  - иначе (default): goto: end

### apply-outcome
- действие: my-cr-comment
- артефакт: cr-comment
- следующий: end
