#!/bin/bash
# Метрики доски (#101): WIP, возраст в статусах, очередь нарядов, tracker.
#
#   bin/board-metrics.sh              # посчитать и записать .kanban/.metrics.json
#   bin/board-metrics.sh --json       # то же машинно
#   bin/board-metrics.sh --no-write   # только чтение
#   bin/board-metrics.sh --check      # код 1, если есть проблемы
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$("$ROOT/bin/node.sh" --which)"
exec "$NODE" "$ROOT/bin/board-metrics.mjs" "$@"
