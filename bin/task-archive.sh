#!/bin/bash
# Архив карточки (ТЗ §5.5, #096): dropped → .kanban/archive/ с причиной.
#
#   bin/task-archive.sh 042 --reason "дубль #041"
#   bin/task-archive.sh 042 --reason "переименована" --renamed-from 017
#   bin/task-archive.sh 042 --reason "заменена" --replaced-by 043
#   bin/task-archive.sh 042 --reason "..." --no-commit   # оставить в дереве
#   bin/task-archive.sh 042 --reason "..." --root DIR    # доска другого проекта
#
# Карточка не удаляется: файл переезжает в `.kanban/archive/<id>.md`, получает
# archived/archive_reason (и replaced_by/renamed_from), и всё это уезжает в git
# одним коммитом. Физическое удаление без архива ловит bin/doctor.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$("$ROOT/bin/node.sh" --which)"
exec "$NODE" "$ROOT/bin/task-archive.mjs" --root "$ROOT" "$@"
