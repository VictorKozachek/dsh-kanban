#!/bin/bash
# Журнал событий доски (#101): одна JSON-строка в .kanban/.events/<UTC-дата>.jsonl.
#
#   bin/kanban-event.sh --type card.status_changed --card 007 --from todo --to in-progress [...]
#
# Обёртка над kanban-event.mjs: находит node (bin/node.sh или системный).
# Если node нет — молча выходит с 0: журнал не должен ломать переход.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE=""
if [[ -f "$ROOT/bin/node.sh" ]]; then
  NODE="$("$ROOT/bin/node.sh" --which 2>/dev/null || true)"
fi
[[ -n "$NODE" ]] || NODE="$(command -v node 2>/dev/null || true)"
[[ -n "$NODE" ]] || exit 0
exec "$NODE" "$ROOT/bin/kanban-event.mjs" "$@"
