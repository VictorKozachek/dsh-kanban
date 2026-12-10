#!/bin/bash
# BOARD.md: пересборка внешним kanban_sync и сверка снапшотом (#100, ТЗ §5.3).
#
#   bin/board-refresh.sh                 # пересобрать BOARD и сверить
#   bin/board-refresh.sh --check         # только сверка (kanban_sync --dir <доска> --check)
#   bin/board-refresh.sh --json          # машинный результат
#   bin/board-refresh.sh --root DIR      # доска другого проекта
#   bin/board-refresh.sh --tool PATH     # явный путь к kanban_sync
#   bin/board-refresh.sh --no-lock       # вызывающий уже держит .kanban/.lock
#
# Плагин BOARD не генерирует: вызывает внешний `tools/kanban_sync.py` (решение
# владельца 03.12) и показывает, сходится ли отчёт с карточками и снапшотом.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$("$ROOT/bin/node.sh" --which)"
exec "$NODE" "$ROOT/bin/board-refresh.mjs" --root "$ROOT" "$@"
