#!/bin/bash
# Обёртка над board-lock.mjs (single-writer `.kanban/.lock`).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$("$ROOT/bin/node.sh" --which 2>/dev/null || command -v node)"
exec "$NODE" "$ROOT/bin/board-lock.mjs" "$@"
