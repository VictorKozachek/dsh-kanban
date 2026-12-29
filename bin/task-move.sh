#!/usr/bin/env bash
#
# Перевести карточку задачи в другой статус и обновить её поля.
#
# Использование:
#   bin/task-move.sh <id> <status> [--owner ID] [--role РОЛЬ] [--note ТЕКСТ]
#                                  [--tokens auto|N] [--branch ВЕТКА]
#                                  [--worktree ПУТЬ] [--no-commit] [--force]
#                                  [--no-board]
#
# Статусы: backlog | todo | in-progress | in-review | testing | ready | merged | blocked | dropped
#
# BOARD.md плагин не генерирует (решение владельца 03.12): после перехода он
# просит внешний `tools/kanban_sync.py` проекта пересобрать отчёт (`--no-board`
# отключает). В рабочем дереве BOARD основного чекаута не трогается: карточка ещё
# не слита. Отчёт живёт в основном чекауте и обновляется там же.
#
# Словарь закрыт (ТЗ §5.2): неизвестный статус — ошибка `unknown_status` с подсказкой.
# Легаси-синоним `review` принимается как in-review с предупреждением, пока в
# `.kanban/board.json` не выключен флаг `allow_legacy_status_aliases` (default true до 1.0).
#
# Разрешённые переходы (протокол — в AGENTS.md):
#   backlog     → todo | blocked | dropped  асайн (с --owner) или «упёрлась до выдачи»
#   todo        → in-progress               исполнитель берёт задачу
#   todo        → backlog                   возврат в очередь: задача ещё не выдана
#   in-progress → in-review                 работа сдана на код-ревью
#   in-review   → in-progress | testing     ревьювер вернул или принял
#   testing     → ready | in-progress       тестировщик принял или вернул
#   ready       → in-progress               оркестратор вернул (конфликт);
#                                            merged — только bin/task-commit.sh
#   backlog|todo|in-progress|in-review|testing|ready → blocked  нужен человек
#   blocked     → in-progress               развязка получена
#   любой (кроме merged/dropped) → dropped  снять карточку в архив (#096)
#   любой       → тот же статус             повторная запись полей
# Недопустимый переход отвергается; --force выполняет его молча.
#
# `backlog` — лог задач: у карточки там нет владельца и роли, поэтому переход
# `backlog → todo` требует `--owner` (это асайн), а прыжок `backlog → in-progress`
# запрещён: сначала выдача в `todo`, чтобы исполнитель получил наряд.
#
# Карточка коммитится в текущую ветку (если это git-репозиторий), чтобы смена
# статуса уехала в слияние вместе с задачей. --no-commit отключает это.
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TASKS_DIR="$ROOT/.kanban/tasks"
STATUSES=(backlog todo in-progress in-review testing ready merged blocked dropped)

# Какие переходы разрешает протокол (см. AGENTS.md). Повторная запись того же
# статуса разрешена всегда: так обновляют owner и note, не двигая карточку.
allowed_targets() {
  case "$1" in
    "" | todo) printf '%s' "in-progress, backlog, blocked, dropped" ;;
    backlog) printf '%s' "todo, blocked, dropped" ;;
    in-progress) printf '%s' "in-review, blocked, dropped" ;;
    in-review) printf '%s' "in-progress, testing, blocked, dropped" ;;
    testing) printf '%s' "ready, in-progress, blocked, dropped" ;;
    ready) printf '%s' "in-progress, blocked, dropped" ;;
    merged) printf '%s' "—" ;;
    blocked) printf '%s' "in-progress, dropped" ;;
    # `dropped` — терминальный статус (#096): снять карточку можно из любого
    # рабочего состояния, вернуть в работу — только осознанно (--force).
    dropped) printf '%s' "—" ;;
    *) printf '%s' "in-progress, in-review, testing, ready, merged, blocked, dropped" ;;
  esac
}

is_allowed_transition() {
  local from="$1" to="$2" list
  [[ "$from" == "$to" ]] && return 0
  list="$(allowed_targets "$from")"
  case ",${list//, /,}," in
    *",$to,"*) return 0 ;;
    *) return 1 ;;
  esac
}

usage() {
  # Весь заголовочный комментарий, кроме shebang и строки `set -euo pipefail`.
  sed -n '3,/^set -euo pipefail/p' "$0" | sed -e 's/^# \{0,1\}//' -e '$d'
}

# `--help` отвечает с нулевым кодом и без обязательных аргументов.
if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then usage; exit 0; fi

if [[ $# -lt 2 ]]; then usage >&2; exit 2; fi

id="${1#\#}"; shift
status="$1"; shift

# Легаси-синоним (`review`) разрешён, пока не выключен флаг в `.kanban/board.json`.
allow_legacy_aliases() {
  python3 - "$ROOT/.kanban/board.json" <<'PY'
import json
import sys

try:
    value = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    print("1")
    raise SystemExit(0)
if not isinstance(value, dict):
    print("1")
    raise SystemExit(0)
flag = value.get("allow_legacy_status_aliases", value.get("allowLegacyStatusAliases", True))
print("1" if flag is not False else "0")
PY
}

# Приведение записи к канону: регистр, пробелы и подчёркивания — не статусы.
status_canon() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -s '[:space:]_' '-' | sed -e 's/^-//' -e 's/-$//'
}

# Канонический статус из произвольной записи; печатает его в stdout.
# Код 2 — статус вне закрытого словаря (сообщение `unknown_status` уже в stderr).
resolve_status() {
  local raw="$1" context="$2" canon
  canon="$(status_canon "$raw")"
  # Пустой статус — не «неизвестный»: у карточки его просто ещё нет.
  if [[ -z "$canon" ]]; then printf '%s' "todo"; return 0; fi
  case " ${STATUSES[*]} " in
    *" $canon "*) printf '%s' "$canon"; return 0 ;;
  esac
  if [[ "$canon" == "done" ]]; then printf '%s' "merged"; return 0; fi
  local legacy=""
  case "$canon" in
    review) legacy="in-review" ;;
  esac
  if [[ -n "$legacy" ]]; then
    if [[ "$(allow_legacy_aliases)" == "1" ]]; then
      printf '%s' "$legacy"
      return 0
    fi
    echo "unknown_status: $context: «${raw}» — легаси-синоним «${legacy}», его приём выключен (allow_legacy_status_aliases: false)" >&2
    return 2
  fi
  echo "unknown_status: $context: «${raw}» не из закрытого словаря" >&2
  echo "допустимо: ${STATUSES[*]}" >&2
  return 2
}

if ! status="$(resolve_status "$status" "аргумент команды")"; then
  exit 2
fi

OWNER=""; ROLE=""; NOTE=""; TOKENS=""; BRANCH=""; WORKTREE=""; DO_COMMIT=1; FORCE=0; DO_BOARD=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --owner) OWNER="${2:?}"; shift 2 ;;
    --owner=*) OWNER="${1#*=}"; shift ;;
    --role) ROLE="${2:?}"; shift 2 ;;
    --role=*) ROLE="${1#*=}"; shift ;;
    --tokens) TOKENS="${2:?}"; shift 2 ;;
    --tokens=*) TOKENS="${1#*=}"; shift ;;
    --note) NOTE="${2:?}"; shift 2 ;;
    --note=*) NOTE="${1#*=}"; shift ;;
    --branch) BRANCH="${2:?}"; shift 2 ;;
    --branch=*) BRANCH="${1#*=}"; shift ;;
    --worktree) WORKTREE="${2:?}"; shift 2 ;;
    --worktree=*) WORKTREE="${1#*=}"; shift ;;
    --no-commit) DO_COMMIT=0; shift ;;
    --no-board) DO_BOARD=0; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "неизвестная опция: $1" >&2; exit 2 ;;
  esac
done

card="$TASKS_DIR/$id.md"
if [[ ! -f "$card" ]]; then
  echo "карточка не найдена: $card" >&2
  exit 1
fi

# Текущий статус: только первый блок front matter между `---`.
current_status() {
  awk 'NR == 1 && $0 == "---" { infm = 1; next }
       infm == 1 && $0 == "---" { exit }
       infm == 1 && /^status:/ {
         sub(/^status:[[:space:]]*/, "");
         gsub(/^"|"$/, "");
         sub(/[[:space:]]+$/, "");
         print;
         exit
       }' "$card"
}

current_raw="$(current_status)"
current=""
# Закрытый словарь действует и на запись в карточке: карточка с неизвестным
# статусом — ошибка (ТЗ §5.2), а не «молча backlog». --force оставляет развязку.
if [[ -n "$current_raw" ]]; then
  if (( FORCE == 0 )); then
    if ! current="$(resolve_status "$current_raw" "карточка $id")"; then
      echo "исправьте status в карточке: $card" >&2
      echo "переход не выполнен; осознанный обход: --force" >&2
      exit 2
    fi
  else
    current="$current_raw"
  fi
fi

# Значение поля front matter (первый блок между `---`).
field_of() {
  awk -v key="$1" '
    NR == 1 && $0 == "---" { infm = 1; next }
    infm == 1 && $0 == "---" { exit }
    infm == 1 && index($0, key ":") == 1 {
      sub("^" key ":[[:space:]]*", "");
      gsub(/^"|"$/, "");
      sub(/[[:space:]]+$/, "");
      # Снять экранирование, которое добавляет yaml_value: \" → ", \\ → \.
      gsub(/\\"/, "\"");
      gsub(/\\\\/, "\\");
      print;
      exit
    }' "$card" | sed -e "s/^[[:space:]']*//" -e "s/[[:space:]']*\$//"
}

# merged ставит только bin/task-commit.sh: он мержит ветку и собирает сообщение
# коммита по правилу проекта. Здесь ловим попытку проскочить мимо него.
if [[ "$status" == "merged" && "$FORCE" == 0 && "$current" != "merged" ]]; then
  echo "статус merged ставит только bin/task-commit.sh: сейчас карточка в «${current:-<без статуса>}», а слияние делается из ready" >&2
  echo "он мержит ветку задачи с сообщением по правилу [{SHORT_BRANCH_NAME}] Message; ручной обход: --force" >&2
  echo "перейти можно так: bin/task-commit.sh $id   (ручной обход: --force)" >&2
  exit 3
fi

# Сначала проверяем сам переход и только потом — кто его делает: иначе
# «merged → in-progress» без имени исполнителя отвечало бы «не знаю, кто берёт»
# вместо «недопустимый переход».
if (( FORCE == 0 )) && ! is_allowed_transition "$current" "$status"; then
  echo "недопустимый переход: ${current:-<без статуса>} → $status" >&2
  echo "разрешено из «${current:-<без статуса>}»: $(allowed_targets "$current")" >&2
  echo "протокол переходов — в AGENTS.md; осознанный обход: --force" >&2
  exit 3
fi

# Асайн — отдельное действие: из backlog задачу выдают в todo сразу с владельцем.
# Без --owner карточка просто вернулась бы в очередь без хозяина, и исполнитель
# не получил бы наряда — поэтому такой переход отвергаем, а не делаем молча.
if (( FORCE == 0 )) && [[ "$current" == "backlog" && "$status" == "todo" && -z "$OWNER" ]]; then
  echo "переход backlog → todo — это асайн: передайте --owner <session-id> исполнителя" >&2
  echo "задача $id осталась в backlog; протокол выдачи — AGENTS.md, пункт 6" >&2
  exit 3
fi

# Задачу выдаёт оркестратор: в работу берут только закреплённое за собой.
# Незакреплённую карточку не берут самовольно, чужую — тем более: иначе двое
# сделают одну работу. Осознанный обход — --force.
#
# Проверяем владельца всюду, где карточку в работу возвращает САМ исполнитель:
# из очереди (todo или пустой статус) и из блокировки (blocked — «нужен человек»,
# снимает её исполнитель). Возвраты из ревью, тестов и готового к слиянию
# (in-review/testing/ready) делает другая роль — их guard не касается, иначе
# ревьювер не смог бы вернуть карточку без --force. Карточка в backlog владельца
# не имеет вовсе, а получает его асайном — этот guard на неё не опирается.
#
# Без этого правила карточку уводили в работу в два шага: todo → blocked →
# in-progress — блокировку ставит кто угодно, а снятие проверок не имело.
guard_owner=1
case "$current" in
  in-review|testing|ready) guard_owner=0 ;;
esac
holder="$(field_of owner)"
caller="${OWNER:-${DSH_SESSION_ID:-}}"

# Под проверкой не только взятие из очереди и разблокировка, но и карточка,
# которая уже в работе, а владельца в ней нет: иначе её допишет себе любой, кто
# её увидел (владелец пропадает через --force или ручную правку).
if (( FORCE == 0 && guard_owner == 1 )) && [[ "$status" == "in-progress" ]] &&
   { [[ "$current" != "in-progress" ]] || [[ -z "$holder" ]]; }; then
  if [[ -z "$caller" ]]; then
    echo "не знаю, кто берёт задачу $id: передайте --owner \"\$DSH_SESSION_ID\"" >&2
    exit 3
  fi
  if [[ -z "$holder" ]]; then
    # Готовую команду не печатаем: она же была и готовым обходом правила.
    echo "задача $id не закреплена: выдаёт её оркестратор — попросите его закрепить" >&2
    echo "карточку за вами; протокол выдачи — AGENTS.md, пункт 6." >&2
    echo "осознанный обход: --force" >&2
    exit 3
  fi
  if [[ "$holder" != "$caller" ]]; then
    echo "задача $id закреплена за $holder: забирать её может только он (или --force)" >&2
    exit 3
  fi
fi

# Смена владельца чужой карточки — только осознанно: иначе правило выдачи
# обходится в два шага (сначала переписать owner на себя, потом взять задачу).
if (( FORCE == 0 )) && [[ -n "$OWNER" ]]; then
  holder="$(field_of owner)"
  if [[ -n "$holder" && "$holder" != "$OWNER" ]]; then
    echo "карточка $id закреплена за $holder: владелец меняется только им самим или осознанно (--force)" >&2
    exit 3
  fi
fi

# ── Board-wide lock (ТЗ §5.1): один writer на .kanban/BOARD ──────────────────
# Внешние writer'ы (task-move, kanban_sync) обязаны уважать `.kanban/.lock`.
# TTL 120 с; lock снимается trap'ом при любом выходе.
BOARD_LOCK_NODE="${NODE_BIN:-node}"
BOARD_LOCK_TTL="${KANBAN_BOARD_LOCK_TTL:-120}"
if [[ -f "$ROOT/bin/board-lock.mjs" ]]; then
  if ! BOARD_LOCK_TOKEN="$("$BOARD_LOCK_NODE" "$ROOT/bin/board-lock.mjs" acquire --root "$ROOT" --session "${caller:-${DSH_SESSION_ID:-}}" --ttl "$BOARD_LOCK_TTL")"; then
    exit 3
  fi
  trap '"$BOARD_LOCK_NODE" "$ROOT/bin/board-lock.mjs" release --root "$ROOT" --token "$BOARD_LOCK_TOKEN" >/dev/null 2>&1 || true' EXIT
fi

# ── Замок карточки/worktree (issue #4) ───────────────────────────────────────
# Два писателя в одном worktree затирают файлы друг друга. Замок берётся при
# переходе в in-progress и снимается при любом уходе из него. Хозяин замка
# продлевает heartbeat каждым вызовом; просроченный замок (TTL) или замок
# мёртвой сессии можно перехватить с предупреждением, живой — только --force.
LOCK_DIR="$ROOT/.kanban/.locks"
LOCK_FILE="$LOCK_DIR/$id.json"
LOCK_TTL_MINUTES="${KANBAN_LOCK_TTL_MINUTES:-720}"

lock_fields() {
  # Печатает: sessionId<TAB>heartbeat_ms (пусто — замка нет/битый).
  python3 - "$LOCK_FILE" <<'PY'
import json
import sys

try:
    value = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    raise SystemExit(0)
session = str(value.get("sessionId") or "")
heartbeat = str(value.get("heartbeat") or "")
print(f"{session}\t{heartbeat}")
PY
}

session_alive() {
  local uuid="${1#session-}"
  local dir
  for dir in "$DSH_HOME"/sessions/*/"$uuid" "$DSH_HOME"/sessions/*/"session-$uuid"; do
    [[ -d "$dir" ]] && return 0
  done
  return 1
}

write_lock() {
  mkdir -p "$LOCK_DIR"
  python3 - "$LOCK_FILE" "$caller" "$ROOT" <<'PY'
import json
import sys
import time

path, session, worktree = sys.argv[1], sys.argv[2], sys.argv[3]
now = int(time.time() * 1000)
value = {"sessionId": session, "worktree": worktree, "since": now, "heartbeat": now}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(value, handle, ensure_ascii=False, indent=2)
    handle.write("\n")
PY
}

if [[ "$status" == "in-progress" ]]; then
  caller="${caller:-$(field_of owner)}"
  if [[ -f "$LOCK_FILE" ]]; then
    IFS=$'\t' read -r lock_holder lock_beat < <(lock_fields)
    if [[ -n "$lock_holder" && "$lock_holder" != "$caller" ]]; then
      now_ms="$(python3 -c 'import time; print(int(time.time()*1000))')"
      fresh=0
      if [[ -n "$lock_beat" ]] && (( now_ms - lock_beat < LOCK_TTL_MINUTES * 60 * 1000 )); then
        fresh=1
      fi
      dead=0
      session_alive "$lock_holder" || dead=1
      if (( FORCE == 0 && fresh == 1 && dead == 0 )); then
        echo "карточку $id держит $lock_holder (worktree $ROOT): два писателя в одном worktree запрещены" >&2
        echo "осознанный обход: --force (только если уверены, что прежний писатель остановлен)" >&2
        exit 3
      fi
      if (( FORCE == 0 )); then
        echo "замок карточки $id просрочен или его сессия мертва — перехватываю" >&2
      fi
    fi
  fi
  write_lock
  echo "замок задачи $id: $caller (worktree $ROOT)" >&2
else
  # Ушли из in-progress — замок больше не нужен.
  rm -f "$LOCK_FILE"
fi

# Значение для YAML: простое — как есть, иначе в кавычках.
yaml_value() {
  local value="$1"
  if [[ "$value" =~ ^[A-Za-z0-9_./@-]+$ ]]; then
    printf '%s' "$value"
  else
    printf '"%s"' "$(printf '%s' "$value" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  fi
}

stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# Права файла в виде числа: mktemp создаёт 0600, и без этого карточка
# «теряет» права при каждой правке (macOS и Linux сообщают их по-разному).
file_mode() {
  stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1" 2>/dev/null || echo 644
}

# Записать/заменить ключ в YAML-front-matter, не трогая остальной файл.
# Значение передаётся через окружение, а не `awk -v`: тот разбирает
# escape-последовательности и падает на переводе строки.
set_field() {
  local key="$1" value="$2" tmp mode
  tmp="$(mktemp "${TMPDIR:-/tmp}/kanban.XXXXXX")"
  mode="$(file_mode "$card")"
  KANBAN_KEY="$key" KANBAN_VALUE="$value" awk '
    BEGIN { key = ENVIRON["KANBAN_KEY"]; val = ENVIRON["KANBAN_VALUE"] }
    NR == 1 && $0 == "---" { infm = 1; print; next }
    infm == 1 && $0 == "---" {
      if (!done) { if (!seen) print key ": " val; done = 1 }
      infm = 0; print; next
    }
    infm == 1 {
      if (index($0, key ":") == 1) { if (!done) { print key ": " val; done = 1; seen = 1 } next }
      print; next
    }
    { print }
  ' "$card" > "$tmp"
  chmod "$mode" "$tmp" 2>/dev/null || true
  mv "$tmp" "$card"
}

# Что было до перехода — для журнала событий (#101).
old_owner="$(field_of owner)"
old_role="$(field_of role)"
old_tracker="$(field_of tracker)"

set_field status "$status"
set_field updated "$stamp"
[[ -n "$OWNER" ]] && set_field owner "$(yaml_value "$OWNER")"
[[ -n "$ROLE" ]] && set_field role "$(yaml_value "$ROLE")"

# В backlog карточка лежит без владельца и роли: это лог нарезанных задач, а не
# чья-то работа. Снимаем оба поля и здесь, а не только при возврате в очередь:
# так карточка, заведённая с --owner или переведённая из todo, не выглядит
# закреплённой, пока оркестратор не выдал её в todo.
if [[ "$status" == "backlog" ]]; then
  set_field owner '""'
  set_field role '""'
fi

# Расход токенов: снимок кумулятивного счётчика сессии на момент передачи.
# Поле на роль, чтобы по карточке было видно, кто сколько съел.
if [[ -n "$TOKENS" ]]; then
  if [[ -z "$ROLE" ]]; then
    echo "--tokens требует --role: расход пишется в поле tokens_<роль>" >&2
    exit 2
  fi
  if [[ "$TOKENS" == "auto" ]]; then
    TOKENS="$("$ROOT/bin/task-usage.sh" 2>/dev/null || true)"
    if [[ -z "$TOKENS" ]]; then
      echo "предупреждение: расход токенов не прочитан (нет кэша проекций) — поле не пишу" >&2
    fi
  fi
  if [[ -n "$TOKENS" ]]; then
    set_field "tokens_$ROLE" "$(yaml_value "$TOKENS")"
    total="$(awk '
      NR == 1 && $0 == "---" { infm = 1; next }
      infm == 1 && $0 == "---" { exit }
      infm == 1 && /^tokens_/ {
        value = $0; sub(/^[^:]*:[[:space:]]*/, "", value); gsub(/"/, "", value);
        if (value ~ /^[0-9]+$/) sum += value
      }
      END { print sum + 0 }' "$card")"
    set_field tokens "$total"
  fi
fi

# Возврат карточки в работу: она снова у своего исполнителя. Владельца не
# трогаем — `owner` и есть исполнитель задачи, он ставится при взятии из очереди;
# а `role` показывает, кто держит карточку сейчас.
if [[ "$status" == "in-progress" && -n "$current" && "$current" != "in-progress" && "$current" != "todo" ]]; then
  set_field role worker
fi

# Метка «с какого времени карточка у текущей роли»: по ней видно застой.
case "$status" in
  in-progress|in-review|testing|blocked) set_field since "$stamp" ;;
  *) set_field since "" ;;
esac
[[ -n "$BRANCH" ]] && set_field branch "$(yaml_value "$BRANCH")"
[[ -n "$WORKTREE" ]] && set_field worktree "$(yaml_value "$WORKTREE")"
# В front matter заметка обязана быть однострочной (доска показывает её на
# карточке), поэтому переводы строк схлопываем, а полный текст пишем в тело.
if [[ -n "$NOTE" ]]; then
  note_inline="$(printf '%s' "$NOTE" | tr '\n' ' ' | sed -e 's/[[:space:]]\{1,\}/ /g' -e 's/^ //' -e 's/ $//')"
  set_field note "$(yaml_value "$note_inline")"

  printf '\n- %s [%s]\n' "$stamp" "$status" >> "$card"
  printf '%s\n' "$NOTE" | sed 's/^/  /' >> "$card"
fi

# ── Журнал событий доски (#101) ───────────────────────────────────────────────
# Кто/что/когда: move, асайн и merged видны внешнему потребителю (файлы
# `.kanban/.events/*.jsonl`). Журнал — подсказка: его ошибка не ломает переход.
new_owner="$(field_of owner)"
new_role="$(field_of role)"
tracker="$(field_of tracker)"
emit_event() {
  local script="$ROOT/bin/kanban-event.sh"
  [[ -f "$script" ]] || return 0
  "$script" --root "$ROOT" "$@" >/dev/null 2>&1 || true
}
if [[ "$current" != "$status" ]]; then
  emit_event --type card.status_changed --card "$id" --from "$current" --to "$status" \
    --actor "${DSH_SESSION_ID:-}" --owner "$new_owner" --role "$new_role"
fi
if [[ "$new_owner" != "$old_owner" ]]; then
  emit_event --type card.assigned --card "$id" --from "$old_owner" --to "$new_owner" \
    --status "$status" --owner "$new_owner" --role "$new_role" --actor "${DSH_SESSION_ID:-}"
fi
if [[ "$status" == "merged" && "$current" != "merged" ]]; then
  # Хук для внешнего YouTrack-инструмента: трекер и признак «его нет».
  tracker_missing=0
  case "$(printf '%s' "$tracker" | tr '[:upper:]' '[:lower:]')" in
    ""|tbd|todo|none|n/a|na|—|-|\?) tracker_missing=1 ;;
  esac
  if [[ "$tracker_missing" == "1" ]]; then
    emit_event --type card.merged --card "$id" --from "$current" --to merged \
      --tracker "$tracker" --owner "$new_owner" --actor "${DSH_SESSION_ID:-}" --bool trackerMissing
  else
    emit_event --type card.merged --card "$id" --from "$current" --to merged \
      --tracker "$tracker" --owner "$new_owner" --actor "${DSH_SESSION_ID:-}"
  fi
fi

# BOARD.md после move (#100, ТЗ §5.3): плагин отчёт не генерирует — зовёт
# внешний `kanban_sync` проекта, если он есть, и сообщает, если пересборка не
# удалась.
#
# В рабочем дереве отчёт не трогаем: карточка ещё не слита, и BOARD основного
# чекаута её видеть не должен (worktree отличается тем, что `.git` — файл, а не
# каталог). Инструмент ищем в самой доске и у старших каталогов до корня
# репозитория: в aif-project `tools/kanban_sync.py` лежит в корне репозитория, а
# доски (`backend`, `frontend`, …) — подкаталоги, и `--dir` принимает путь доски.
BOARD_REFRESHED=0

refresh_board() {
  (( DO_BOARD == 1 )) || return 0
  local top="" dir="" found=0
  top="$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null || true)"
  [[ -n "$top" ]] || return 0
  [[ -f "$top/.git" ]] && return 0   # рабочее дерево: карточка ещё не слита
  if [[ -n "${KANBAN_BOARD_SYNC:-}" ]]; then
    found=1
  else
    dir="$ROOT"
    while :; do
      if [[ -f "$dir/tools/kanban_sync.py" ]] ||
         [[ -f "$dir/tools/kanban_sync.sh" ]] ||
         [[ -f "$dir/tools/kanban_sync.mjs" ]] ||
         [[ -f "$dir/tools/kanban_sync.js" ]] ||
         [[ -f "$dir/.kanban/tools/kanban_sync.py" ]]; then
        found=1
        break
      fi
      [[ "$dir" == "$top" ]] && break
      [[ "$dir" == "/" ]] && break
      dir="$(dirname "$dir")"
    done
  fi
  (( found == 1 )) || return 0
  local node output code=0
  if [[ -x "$ROOT/bin/node.sh" ]] || [[ -f "$ROOT/bin/node.sh" ]]; then
    node="$("$ROOT/bin/node.sh" --which 2>/dev/null || true)"
  fi
  [[ -n "${node:-}" ]] || node="$(command -v node 2>/dev/null || true)"
  if [[ -z "$node" ]]; then
    echo "предупреждение: BOARD не пересобран — node не найден" >&2
    return 0
  fi
  # Старый проект без обновлённого bin/: просто некому пересобирать BOARD.
  [[ -f "$ROOT/bin/board-refresh.mjs" ]] || return 0
  # Замок доски уже держит этот вызов task-move, поэтому --no-lock.
  # Снапшот пишет сам `board-refresh` — и только если `.kanban/.sync/` в
  # `.gitignore` (проверка в `dsh-kanban/lib/board-md.js`, одна на move/CLI/кнопку):
  # иначе служебный файл оставил бы грязное дерево.
  output="$("$node" "$ROOT/bin/board-refresh.mjs" --root "$ROOT" --no-lock --quiet 2>&1)" || code=$?
  if (( code != 0 )); then
    echo "предупреждение: BOARD.md не пересобран (код $code): ${output:-нет вывода}" >&2
  else
    BOARD_REFRESHED=1
  fi
  return 0
}

# Путь BOARD.md, который надо взять в коммит вместе с карточкой (#104).
#
# Только «свой» отчёт: пересобранный в этом же вызове внешним sync, лежащий в
# доске и не игнорируемый (игнорируемый BOARD — личное дело проекта, его не
# коммитим). Пустой ответ — брать нечего.
board_commit_path() {
  (( BOARD_REFRESHED == 1 )) || return 1
  [[ -f "$ROOT/BOARD.md" ]] || return 1
  git -C "$ROOT" check-ignore -q -- BOARD.md 2>/dev/null && return 1
  printf '%s' "BOARD.md"
}

# Смена статуса должна уехать в ветку вместе с задачей: иначе слияние принесёт
# в основной чекаут карточку со старым статусом.
#
# Сначала пересобираем BOARD внешним sync (#100), затем коммитим карточку и
# BOARD ОДНИМ коммитом по явным путям (#104, ТЗ §5.8) — без `git add -A`: чужие
# и служебные файлы в коммит не попадают, дерево после move остаётся чистым.
refresh_board

if (( DO_COMMIT == 1 )) && git -C "$ROOT" rev-parse --show-toplevel >/dev/null 2>&1; then
  card_relative=".kanban/tasks/$id.md"
  commit_paths=("$card_relative")
  if board_relative="$(board_commit_path)"; then
    commit_paths+=("$board_relative")
  fi
  if git -C "$ROOT" add -- "${commit_paths[@]}" >/dev/null 2>&1 &&
     git -C "$ROOT" commit -q -m "kanban($id): $status" -- "${commit_paths[@]}" >/dev/null 2>&1; then
    if (( ${#commit_paths[@]} > 1 )); then
      echo "задача $id → $status ($card), карточка и ${commit_paths[1]} закоммичены"
    else
      echo "задача $id → $status ($card), карточка закоммичена"
    fi
    exit 0
  fi
  echo "предупреждение: карточка изменена, но не закоммичена (нет git identity или нечего коммитить)" >&2
  echo "             закоммитьте вручную: git add ${commit_paths[*]} && git commit -m 'kanban($id): $status'" >&2
fi

echo "задача $id → $status ($card)"
