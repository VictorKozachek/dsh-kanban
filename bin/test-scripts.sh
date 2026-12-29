#!/usr/bin/env bash
#
# Регрессии на грабли оболочки и на пути отказа скриптов набора.
#
# Отдельно от bin/test.sh не для красоты: скрипты запускаются СИСТЕМНЫМ
# /bin/bash (на macOS это 3.2), потому что именно там ломаются вещи, которых не
# видно в bash 5: пустой массив под `set -u`, разворачивание `${arr[@]}`.
#
#   bin/test-scripts.sh
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SYS_BASH=/bin/bash
[[ -x "$SYS_BASH" ]] || SYS_BASH="$(command -v bash)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

failures=0
pass() { echo "   ok: $1"; }
fail() { echo "   ПРОВАЛ: $1" >&2; failures=$((failures + 1)); }

make_repo() {
  local dir="$1"
  mkdir -p "$dir/bin"
  ( cd "$dir" &&
    git init -q -b main . &&
    git config user.email test@example.com &&
    git config user.name test &&
    echo "app" > app.txt &&
    printf 'worktrees/\n' > .gitignore &&
    cp -p "$ROOT/bin/task-new.sh" "$ROOT/bin/task-move.sh" "$ROOT/bin/board-sync.sh" \
    "$ROOT/bin/task-commit.sh" "$ROOT/bin/task-usage.sh" \
    "$ROOT/bin/backlog-fill.sh" "$ROOT/bin/spec-new.sh" "$ROOT/bin/task-assign.sh" bin/ &&
    git add . &&
    git commit -qm init )
}

echo "== права и запуск так, как написано в документации"
for script in "$ROOT"/bin/*.sh; do
  name="$(basename "$script")"
  if [[ -x "$script" ]]; then pass "$name исполняемый"; else fail "$name НЕ исполняемый (а документация зовёт его напрямую)"; fi
done
if git -C "$ROOT" ls-files -s bin/ | awk '$1 != "100755" {print $4}' | grep -q .; then
  fail "часть bin/*.sh лежит в git без бита исполнения"
else
  pass "все bin/*.sh в git с битом исполнения (100755)"
fi

echo "== board-sync без worktree (пустой массив под set -u, bash 3.2)"
repo="$WORK/proj"
make_repo "$repo"
( cd "$repo" && ./bin/board-sync.sh >/dev/null 2>"$WORK/err1" )
if (( $? == 0 )); then pass "манифест собирается при нуле worktree"; else fail "board-sync упал: $(cat "$WORK/err1")"; fi
if python3 -c "
import json,sys
data = json.load(open('$repo/.kanban/worktrees.json'))
sys.exit(0 if data['cards'] == [] else 1)
"; then pass "манифест содержит пустой список карточек"; else fail "манифест не пуст"; fi
( cd "$repo" && ./bin/board-sync.sh --print >"$WORK/out2" 2>&1 )
if grep -q "открытых карточек в worktree нет" "$WORK/out2"; then pass "режим --print при нуле worktree"; else fail "--print не отработал: $(cat "$WORK/out2")"; fi

echo "== полный цикл карточки в ветке"
( cd "$repo" && ./bin/task-new.sh "Задача из теста" --owner sess-test >/dev/null 2>&1 )
if [[ -f "$repo/worktrees/001/.kanban/tasks/001.md" ]]; then
  pass "карточка создаётся внутри worktree (в проекте, не рядом)"
else
  fail "карточки нет в worktrees/001"
fi
if git -C "$repo" check-ignore -q worktrees/001; then pass "worktrees/ игнорируется git"; else fail "worktrees/ не в .gitignore"; fi
if ( cd "$repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-test --role worker >/dev/null 2>&1 ); then
  pass "исполнитель двигает карточку из своего worktree"
else
  fail "исполнитель не смог подвинуть карточку"
fi
if grep -q '^role: worker' "$repo/worktrees/001/.kanban/tasks/001.md"; then
  pass "роль записана в карточку"
else
  fail "role: $(grep '^role:' "$repo/worktrees/001/.kanban/tasks/001.md")"
fi
( cd "$repo" && ./bin/board-sync.sh >/dev/null 2>&1 )
if python3 -c "
import json,sys
data = json.load(open('$repo/.kanban/worktrees.json'))
sys.exit(0 if data['cards'] == ['worktrees/001/.kanban/tasks/001.md'] else 1)
"; then
  pass "манифест пишет относительный путь для worktree внутри проекта"
else
  fail "манифест: $(cat "$repo/.kanban/worktrees.json")"
fi
if ( cd "$repo" && git merge -q --no-ff task/001 -m merge >/dev/null 2>&1 ) &&
   grep -q '^status: in-progress' "$repo/.kanban/tasks/001.md"; then
  pass "после слияния статус приезжает в основной чекаут"
else
  fail "слияние не принесло карточку"
fi

echo "== board-sync из рабочего дерева задачи: громкий отказ, а не пустой манифест"
if ( cd "$repo/worktrees/001" && ./bin/board-sync.sh >"$WORK/out5" 2>&1 ); then
  fail "board-sync из worktree не должен завершаться успехом"
else
  if grep -q "только из ОСНОВНОГО чекаута" "$WORK/out5"; then
    pass "отказ с объяснением"
  else
    fail "непонятный отказ: $(cat "$WORK/out5")"
  fi
fi

echo "== многострочная заметка и права карточки"
card="$repo/worktrees/001/.kanban/tasks/001.md"
chmod 644 "$card"
if ( cd "$repo/worktrees/001" && ./bin/task-move.sh 001 in-review --note "$(printf 'первая строка\nвторая строка')" >"$WORK/out6" 2>&1 ); then
  pass "многострочная заметка принимается"
else
  fail "многострочный --note: $(cat "$WORK/out6")"
fi
if grep -q '^note: ' "$card" && [[ "$(grep -c '^note: ' "$card")" == "1" ]]; then
  pass "в front matter заметка однострочная"
else
  fail "front matter заметки: $(grep -c '^note: ' "$card") строк"
fi
if grep -q "вторая строка" "$card"; then pass "полный текст заметки сохранён в теле"; else fail "вторая строка потерялась"; fi
mode="$(stat -f '%Lp' "$card" 2>/dev/null || stat -c '%a' "$card")"
if [[ "$mode" == "644" ]]; then pass "права карточки сохранились (644)"; else fail "права стали $mode"; fi
if grep -q '^status: in-review' "$card"; then pass "статус in-review записан"; else fail "статус: $(grep '^status:' "$card")"; fi

echo "== протокол переходов: недопустимый отвергается, --force выполняет его"
if ( cd "$repo/worktrees/001" && ./bin/task-move.sh 001 merged --no-commit >"$WORK/out7" 2>&1 ); then
  fail "in-review → merged не должен проходить"
else
  if grep -q "task-commit.sh" "$WORK/out7"; then
    pass "отказ с указанием на task-commit.sh"
  else
    fail "непонятный отказ: $(cat "$WORK/out7")"
  fi
fi
if ( cd "$repo/worktrees/001" && ./bin/task-move.sh 001 testing --no-commit >/dev/null 2>&1 ); then
  pass "in-review → testing разрешён (ревьювер принял)"
else
  fail "разрешённый переход отклонён"
fi
if ( cd "$repo/worktrees/001" && ./bin/task-move.sh 001 ready --no-commit >/dev/null 2>&1 ); then
  pass "testing → ready разрешён (тестировщик принял)"
else
  fail "testing → ready отклонён"
fi
if ( cd "$repo/worktrees/001" && ./bin/task-move.sh 001 merged --force --no-commit >/dev/null 2>&1 ) &&
   grep -q '^status: merged' "$card"; then
  pass "--force выполняет недопустимый переход"
else
  fail "--force не сработал"
fi

echo "== бэклог: карточка без владельца, асайн в todo, запрет прыжка в работу"
backlog_repo="$WORK/backlog"
make_repo "$backlog_repo"
if ( cd "$backlog_repo" && ./bin/task-new.sh "Задача в бэклог" --no-worktree --backlog >"$WORK/backlog1" 2>&1 ); then
  pass "task-new.sh --backlog заводит карточку"
else
  fail "task-new.sh --backlog: $(cat "$WORK/backlog1")"
fi
backlog_card="$backlog_repo/.kanban/tasks/001.md"
if grep -q '^status: backlog' "$backlog_card" && grep -q '^owner: ""' "$backlog_card"; then
  pass "карточка в backlog без владельца"
else
  fail "карточка бэклога: $(grep -E '^(status|owner):' "$backlog_card")"
fi
if ( cd "$backlog_repo" && ./bin/task-new.sh "С владельцем" --no-worktree --backlog --owner sess-x >"$WORK/backlog2" 2>&1 ); then
  fail "--backlog с --owner должен отвергаться"
else
  pass "--backlog с --owner отвергается"
fi
if ( cd "$backlog_repo" && ./bin/task-move.sh 001 in-progress --owner sess-x >"$WORK/backlog3" 2>&1 ); then
  fail "backlog → in-progress должен быть запрещён"
else
  if grep -q "недопустимый переход" "$WORK/backlog3"; then
    pass "backlog → in-progress запрещён с объяснением"
  else
    fail "сообщение: $(cat "$WORK/backlog3")"
  fi
fi
if ( cd "$backlog_repo" && ./bin/task-move.sh 001 todo >"$WORK/backlog4" 2>&1 ); then
  fail "backlog → todo без --owner должен отвергаться"
else
  if grep -q "асайн" "$WORK/backlog4"; then
    pass "backlog → todo без --owner отвергается как асайн"
  else
    fail "сообщение: $(cat "$WORK/backlog4")"
  fi
fi
if ( cd "$backlog_repo" && ./bin/task-move.sh 001 todo --owner sess-worker >/dev/null 2>&1 ) &&
   grep -q '^status: todo' "$backlog_card" && grep -q '^owner: sess-worker' "$backlog_card"; then
  pass "backlog → todo --owner закрепляет задачу за исполнителем"
else
  fail "асайн не сработал: $(grep -E '^(status|owner):' "$backlog_card")"
fi
if ( cd "$backlog_repo" && ./bin/task-move.sh 001 backlog >/dev/null 2>&1 ) &&
   grep -q '^status: backlog' "$backlog_card" && grep -q '^owner: ""' "$backlog_card"; then
  pass "todo → backlog возвращает задачу в очередь без владельца"
else
  fail "возврат в очередь: $(grep -E '^(status|owner):' "$backlog_card")"
fi

echo "== спецификации: сквозной номер и поле spec в карточке"
spec_repo="$WORK/spec"
make_repo "$spec_repo"
if ( cd "$spec_repo" && ./bin/spec-new.sh "Первая спека" >"$WORK/spec1" 2>&1 ) &&
   [[ -f "$spec_repo/.kanban/specs/001.md" ]] &&
   grep -q '^# Спека 001:' "$spec_repo/.kanban/specs/001.md" &&
   grep -q '^Статус:' "$spec_repo/.kanban/specs/001.md" &&
   grep -q '^## Зачем' "$spec_repo/.kanban/specs/001.md" &&
   grep -q '^## Требования' "$spec_repo/.kanban/specs/001.md" &&
   grep -q '^## Вне скоупа' "$spec_repo/.kanban/specs/001.md"; then
  pass "spec-new.sh заводит первый файл по шаблону"
else
  fail "spec-new.sh: $(cat "$WORK/spec1" 2>/dev/null)"
fi
if ( cd "$spec_repo" && ./bin/spec-new.sh "Вторая спека" >/dev/null 2>&1 ) &&
   [[ -f "$spec_repo/.kanban/specs/002.md" ]]; then
  pass "spec-new.sh берёт следующий свободный номер"
else
  fail "второй номер: $(ls "$spec_repo/.kanban/specs" 2>/dev/null)"
fi
if ( cd "$spec_repo" && ./bin/task-new.sh "Задача из спеки" --no-worktree --spec 001 >/dev/null 2>&1 ) &&
   grep -q '^spec: "001"' "$spec_repo/.kanban/tasks/001.md"; then
  pass "task-new.sh --spec пишет поле spec"
else
  fail "spec в карточке: $(grep '^spec:' "$spec_repo/.kanban/tasks/001.md" 2>/dev/null)"
fi
if ( cd "$spec_repo" && ./bin/task-new.sh "Без спеки" --no-worktree >/dev/null 2>&1 ) &&
   grep -q '^spec: ""' "$spec_repo/.kanban/tasks/002.md"; then
  pass "без --spec поле spec пустое"
else
  fail "пустой spec: $(grep '^spec:' "$spec_repo/.kanban/tasks/002.md" 2>/dev/null)"
fi
if ( cd "$spec_repo" && ./bin/task-new.sh "Плохая ссылка" --no-worktree --spec 099 >"$WORK/spec2" 2>&1 ); then
  fail "task-new.sh --spec на несуществующую спеку должен отвергаться"
else
  pass "task-new.sh --spec на несуществующую спеку отвергается"
fi

echo "== спецификации: номер — числовой префикс имени (001-backlog.md занимает 001)"
slug_repo="$WORK/spec-slug"
make_repo "$slug_repo"
mkdir -p "$slug_repo/.kanban/specs"
printf '# Спека 001: бэклог\n\nСтатус: принята.\n' > "$slug_repo/.kanban/specs/001-backlog.md"
if ( cd "$slug_repo" && ./bin/spec-new.sh "Следующая" >"$WORK/spec3" 2>&1 ) &&
   [[ -f "$slug_repo/.kanban/specs/002.md" ]] &&
   [[ ! -e "$slug_repo/.kanban/specs/001.md" ]]; then
  pass "spec-new не выдаёт номер, занятый спекой со слагом"
else
  fail "slug-нумерация: $(cat "$WORK/spec3" 2>/dev/null); $(ls "$slug_repo/.kanban/specs" 2>/dev/null)"
fi
if ( cd "$slug_repo" && ./bin/task-new.sh "Задача из спеки со слагом" --no-worktree --spec 001 >/dev/null 2>&1 ) &&
   grep -q '^spec: "001"' "$slug_repo/.kanban/tasks/001.md"; then
  pass "task-new.sh --spec 001 работает при файле 001-backlog.md"
else
  fail "--spec по слагу: $(grep '^spec:' "$slug_repo/.kanban/tasks/001.md" 2>/dev/null)"
fi
# Дыра в нумерации: 001-backlog, 003 и 004-ещё — следующий свободный номер 002.
rm -f "$slug_repo/.kanban/specs/002.md"
printf '# Спека 003\n' > "$slug_repo/.kanban/specs/003.md"
printf '# Спека 004\n\nСтатус: черновик.\n' > "$slug_repo/.kanban/specs/004-ещё.md"
if ( cd "$slug_repo" && ./bin/spec-new.sh "В дыру" >"$WORK/spec4" 2>&1 ) &&
   [[ -f "$slug_repo/.kanban/specs/002.md" ]]; then
  pass "spec-new берёт первый свободный номер (002 в дыре 001/003/004)"
else
  fail "дыра в нумерации: $(ls "$slug_repo/.kanban/specs" 2>/dev/null)"
fi

echo "== выдача из бэклога: минимум todo, FIFO по id, пул исполнителей"
fill_repo="$WORK/fill"
make_repo "$fill_repo"
( cd "$fill_repo" && ./bin/task-new.sh "А" --backlog --no-worktree >/dev/null 2>&1 &&
  ./bin/task-new.sh "Б" --backlog --no-worktree >/dev/null 2>&1 &&
  ./bin/task-new.sh "В" --backlog --no-worktree >/dev/null 2>&1 )
mkdir -p "$fill_repo/.kanban"
printf '{\n  "minTodo": 2\n}\n' > "$fill_repo/.kanban/board.json"
printf '[\n  "sess-a",\n  "sess-b"\n]\n' > "$fill_repo/.kanban/.workers.json"

before="$( cd "$fill_repo" && git status --porcelain .kanban/tasks )"
if ( cd "$fill_repo" && ./bin/backlog-fill.sh --dry-run >"$WORK/fill1" 2>&1 ); then
  if grep -q "#001 → sess-a" "$WORK/fill1" && grep -q "#002 → sess-b" "$WORK/fill1"; then
    pass "--dry-run показывает план выдачи по FIFO"
  else
    fail "план dry-run: $(cat "$WORK/fill1")"
  fi
else
  fail "dry-run упал: $(cat "$WORK/fill1")"
fi
after="$( cd "$fill_repo" && git status --porcelain .kanban/tasks )"
if [[ "$before" == "$after" ]]; then
  pass "--dry-run не меняет файлы"
else
  fail "--dry-run изменил доску: $after"
fi

if ( cd "$fill_repo" && ./bin/backlog-fill.sh >"$WORK/fill2" 2>&1 ); then
  pass "backlog-fill выдаёт задачи при недоборе"
else
  fail "backlog-fill: $(cat "$WORK/fill2")"
fi
if grep -q '^status: todo' "$fill_repo/.kanban/tasks/001.md" && grep -q '^owner: sess-a' "$fill_repo/.kanban/tasks/001.md" &&
   grep -q '^status: todo' "$fill_repo/.kanban/tasks/002.md" && grep -q '^owner: sess-b' "$fill_repo/.kanban/tasks/002.md" &&
   grep -q '^status: backlog' "$fill_repo/.kanban/tasks/003.md"; then
  pass "первая карточка ушла первому свободному, вторая — следующему"
else
  fail "выдача: $(grep -H -E '^(status|owner):' "$fill_repo"/.kanban/tasks/*.md | tr '\n' ' ')"
fi
if ( cd "$fill_repo" && ./bin/backlog-fill.sh >"$WORK/fill3" 2>&1 ) && grep -q "пополнять нечего" "$WORK/fill3"; then
  pass "повторный запуск при полном todo ничего не меняет"
else
  fail "повторный запуск: $(cat "$WORK/fill3" 2>/dev/null)"
fi
( cd "$fill_repo" && ./bin/task-move.sh 001 in-progress --owner sess-a >/dev/null 2>&1 )
if ( cd "$fill_repo" && ./bin/backlog-fill.sh >"$WORK/fill4" 2>&1 ) &&
   grep -q '^status: todo' "$fill_repo/.kanban/tasks/003.md" &&
   grep -q '^owner: sess-b' "$fill_repo/.kanban/tasks/003.md"; then
  pass "занятой сессии задача не выдаётся"
else
  fail "выдача занятому: $(cat "$WORK/fill4" 2>/dev/null)"
fi

echo "== backlog-fill: отказы и fallback пула исполнителей"
edge_repo="$WORK/fill-edge"
make_repo "$edge_repo"
( cd "$edge_repo" && ./bin/task-new.sh "Занят 1" --no-worktree --owner sess-a >/dev/null 2>&1 &&
  ./bin/task-new.sh "Занят 2" --no-worktree --owner sess-b >/dev/null 2>&1 &&
  ./bin/task-new.sh "Ждёт" --backlog --no-worktree >/dev/null 2>&1 )
mkdir -p "$edge_repo/.kanban"
printf '{"minTodo": 2}\n' > "$edge_repo/.kanban/board.json"
printf '["sess-a","sess-b"]\n' > "$edge_repo/.kanban/.workers.json"
( cd "$edge_repo" && ./bin/task-move.sh 001 in-progress --owner sess-a >/dev/null 2>&1 &&
  ./bin/task-move.sh 002 in-progress --owner sess-b >/dev/null 2>&1 )
fill_code=0
( cd "$edge_repo" && ./bin/backlog-fill.sh >"$WORK/fill5" 2>&1 ) || fill_code=$?
if [[ "$fill_code" == "3" ]] && grep -q "нет свободных исполнителей" "$WORK/fill5"; then
  pass "нет свободных исполнителей — код 3 и объяснение"
else
  fail "нет свободных: код $fill_code, $(cat "$WORK/fill5" 2>/dev/null)"
fi
printf '{"minTodo": }\n' > "$edge_repo/.kanban/board.json"
fill_code=0
( cd "$edge_repo" && ./bin/backlog-fill.sh >"$WORK/fill6" 2>&1 ) || fill_code=$?
if [[ "$fill_code" == "1" ]] && grep -q "minTodo" "$WORK/fill6"; then
  pass "битый board.json — код 1 и объяснение"
else
  fail "битый конфиг: код $fill_code, $(cat "$WORK/fill6" 2>/dev/null)"
fi

# Синоним статуса как на доске: wip — это in-progress, исполнитель занят.
edge_card="$edge_repo/.kanban/tasks/001.md"
awk '{ if ($0 == "status: in-progress") print "status: wip"; else print }' "$edge_card" > "$edge_card.tmp" &&
  mv "$edge_card.tmp" "$edge_card"
printf '{"minTodo": 2}\n' > "$edge_repo/.kanban/board.json"
fill_code=0
( cd "$edge_repo" && ./bin/backlog-fill.sh >"$WORK/fill9" 2>&1 ) || fill_code=$?
if [[ "$fill_code" == "3" ]] && grep -q "нет свободных исполнителей" "$WORK/fill9" &&
   grep -q '^status: backlog' "$edge_repo/.kanban/tasks/003.md"; then
  pass "status wip считается работой: занятой сессии задача не идёт"
else
  fail "wip как in-progress: код $fill_code, $(cat "$WORK/fill9" 2>/dev/null)"
fi

# Пул без запятой — битый JSON, а не «две сессии».
printf '["sess-a" "sess-b"]\n' > "$edge_repo/.kanban/.workers.json"
fill_code=0
( cd "$edge_repo" && ./bin/backlog-fill.sh >"$WORK/fill10" 2>&1 ) || fill_code=$?
if [[ "$fill_code" == "1" ]] && grep -q "workers.json" "$WORK/fill10"; then
  pass "массив пула без запятой — код 1"
else
  fail "битый пул: код $fill_code, $(cat "$WORK/fill10" 2>/dev/null)"
fi
printf '["sess-a","sess-b"]\n' > "$edge_repo/.kanban/.workers.json"

# Ошибка использования --min — код 2, а не ошибка конфига.
fill_code=0
( cd "$edge_repo" && ./bin/backlog-fill.sh --min abc >"$WORK/fill11" 2>&1 ) || fill_code=$?
if [[ "$fill_code" == "2" ]] && grep -q -- "--min" "$WORK/fill11"; then
  pass "--min с мусором — код 2 (ошибка использования)"
else
  fail "--min abc: код $fill_code, $(cat "$WORK/fill11" 2>/dev/null)"
fi

empty_repo="$WORK/fill-empty"
make_repo "$empty_repo"
mkdir -p "$empty_repo/.kanban/tasks"
printf '{"minTodo": 2}\n' > "$empty_repo/.kanban/board.json"
fill_code=0
( cd "$empty_repo" && ./bin/backlog-fill.sh >"$WORK/fill7" 2>&1 ) || fill_code=$?
if [[ "$fill_code" == "3" ]] && grep -q "backlog пуст" "$WORK/fill7"; then
  pass "backlog пуст при недоборе — код 3"
else
  fail "пустой backlog: код $fill_code, $(cat "$WORK/fill7" 2>/dev/null)"
fi

fallback_repo="$WORK/fill-fallback"
make_repo "$fallback_repo"
( cd "$fallback_repo" && ./bin/task-new.sh "Из бэклога" --backlog --no-worktree >/dev/null 2>&1 )
mkdir -p "$fallback_repo/.kanban"
printf '{"minTodo": 1}\n' > "$fallback_repo/.kanban/board.json"
printf '{"worker":"sess-z","reviewer":"sess-r"}\n' > "$fallback_repo/.kanban/.watcher-roles.json"
if ( cd "$fallback_repo" && ./bin/backlog-fill.sh >"$WORK/fill8" 2>&1 ) &&
   grep -q '^owner: sess-z' "$fallback_repo/.kanban/tasks/001.md"; then
  pass "без .workers.json пул берётся из .watcher-roles.json"
else
  fail "fallback пула: $(cat "$WORK/fill8" 2>/dev/null)"
fi

echo "== backlog-fill: занятость исполнителя в рабочих деревьях"
# Карточка для стенда: критерий занятости — статус и owner, остальное не важно.
write_card() { # файл id статус владелец [updated] [role]
  printf -- '---\nid: "%s"\ntitle: Задача %s\nstatus: %s\nowner: "%s"\nrole: "%s"\nupdated: "%s"\n---\n' \
    "$2" "$2" "$3" "$4" "${6:-}" "${5:-2026-10-21T10:00:00Z}" > "$1"
}

# Кто записан во владельцах карточки: task-move пишет простое значение без кавычек.
written_owner() {
  awk 'NR > 1 && $0 == "---" { exit }
       /^owner:/ { sub(/^owner:[ \t]*/, ""); gsub(/"/, ""); sub(/[ \t]+$/, ""); print; exit }' "$1"
}

# Значение произвольного поля карточки без кавычек и хвостовых пробелов.
written_field() {
  awk -v key="$2" '
    NR > 1 && $0 == "---" { exit }
    index($0, key ":") == 1 {
      sub("^" key ":[ \t]*", "")
      gsub(/"/, "")
      sub(/[ \t]+$/, "")
      print
      exit
    }' "$1"
}

# Исполнитель держит задачу в работе внутри рабочего дерева (так выглядит задача,
# заведённая штатным task-new.sh) — он занят, задача уходит следующему.
tree_repo="$WORK/fill-tree"
make_repo "$tree_repo"
( cd "$tree_repo" && ./bin/task-new.sh "Ждёт выдачи" --backlog --no-worktree >/dev/null 2>&1 )
mkdir -p "$tree_repo/.kanban" "$tree_repo/worktrees/077/.kanban/tasks"
printf '{"minTodo": 1}\n' > "$tree_repo/.kanban/board.json"
printf '["sess-a","sess-b"]\n' > "$tree_repo/.kanban/.workers.json"
write_card "$tree_repo/worktrees/077/.kanban/tasks/077.md" 077 in-progress sess-a
fill_code=0
( cd "$tree_repo" && ./bin/backlog-fill.sh >"$WORK/fill12" 2>&1 ) || fill_code=$?
tree_owner="$(written_owner "$tree_repo/.kanban/tasks/001.md")"
if [[ "$fill_code" == "0" ]] && [[ "$tree_owner" == "sess-b" ]]; then
  pass "исполнитель с работой в дереве занят: задача ушла следующему свободному"
else
  fail "занятость в дереве: код $fill_code, owner '$tree_owner', $(cat "$WORK/fill12" 2>/dev/null)"
fi

# Унаследованная копия чужой карточки в дереве занятости не создаёт: из дерева
# берётся только одноимённая карточка.
inherit_repo="$WORK/fill-inherit"
make_repo "$inherit_repo"
( cd "$inherit_repo" && ./bin/task-new.sh "Ждёт выдачи" --backlog --no-worktree >/dev/null 2>&1 )
mkdir -p "$inherit_repo/.kanban" "$inherit_repo/worktrees/077/.kanban/tasks"
printf '{"minTodo": 1}\n' > "$inherit_repo/.kanban/board.json"
printf '["sess-a"]\n' > "$inherit_repo/.kanban/.workers.json"
write_card "$inherit_repo/worktrees/077/.kanban/tasks/001.md" 001 in-progress sess-a
fill_code=0
( cd "$inherit_repo" && ./bin/backlog-fill.sh >"$WORK/fill13" 2>&1 ) || fill_code=$?
inherit_owner="$(written_owner "$inherit_repo/.kanban/tasks/001.md")"
if [[ "$fill_code" == "0" ]] && [[ "$inherit_owner" == "sess-a" ]]; then
  pass "унаследованная копия чужой карточки в дереве занятости не создаёт"
else
  fail "унаследованная копия: код $fill_code, owner '$inherit_owner', $(cat "$WORK/fill13" 2>/dev/null)"
fi

# Битый и пустой каталог дерева не ломает подсчёт: карточка без front matter не
# считается карточкой, каталог без `.kanban/tasks` и файл в `worktrees/` — тоже.
broken_repo="$WORK/fill-broken"
make_repo "$broken_repo"
( cd "$broken_repo" && ./bin/task-new.sh "Ждёт выдачи" --backlog --no-worktree >/dev/null 2>&1 )
mkdir -p "$broken_repo/.kanban" "$broken_repo/worktrees/без-доски" \
  "$broken_repo/worktrees/078/.kanban/tasks"
printf '{"minTodo": 1}\n' > "$broken_repo/.kanban/board.json"
printf '["sess-a"]\n' > "$broken_repo/.kanban/.workers.json"
printf 'без front matter\n' > "$broken_repo/worktrees/078/.kanban/tasks/078.md"
printf 'не дерево\n' > "$broken_repo/worktrees/мусор"
fill_code=0
( cd "$broken_repo" && ./bin/backlog-fill.sh >"$WORK/fill14" 2>&1 ) || fill_code=$?
broken_owner="$(written_owner "$broken_repo/.kanban/tasks/001.md")"
if [[ "$fill_code" == "0" ]] && [[ "$broken_owner" == "sess-a" ]] &&
   grep -q 'выдано: #001' "$WORK/fill14"; then
  pass "битый и пустой каталог дерева не ломает подсчёт"
else
  fail "битые деревья: код $fill_code, owner '$broken_owner', $(cat "$WORK/fill14" 2>/dev/null)"
fi

# Частичный backlog: недобор 2, в очереди одна карточка — выдана одна, код 3 и
# честный итог с недобором.
partial_repo="$WORK/fill-partial"
make_repo "$partial_repo"
( cd "$partial_repo" && ./bin/task-new.sh "Единственная" --backlog --no-worktree >/dev/null 2>&1 )
mkdir -p "$partial_repo/.kanban"
printf '{"minTodo": 2}\n' > "$partial_repo/.kanban/board.json"
printf '["sess-a","sess-b"]\n' > "$partial_repo/.kanban/.workers.json"
fill_code=0
( cd "$partial_repo" && ./bin/backlog-fill.sh >"$WORK/fill15" 2>&1 ) || fill_code=$?
if [[ "$fill_code" == "3" ]] && grep -q "выдано 1 из 2" "$WORK/fill15" &&
   grep -q "backlog исчерпан" "$WORK/fill15" &&
   grep -q '^status: todo' "$partial_repo/.kanban/tasks/001.md"; then
  pass "частичный backlog: выдано 1 из 2, код 3 и «backlog исчерпан»"
else
  fail "частичный backlog: код $fill_code, $(cat "$WORK/fill15" 2>/dev/null)"
fi

echo "== backlog-fill: выдача из backlog, когда задача живёт в ветке"
# Карточка-кандидат в ветке задачи: рабочее дерево настоящее, со своей копией
# bin/task-move.sh (иначе выдача из дерева некуда идти).
branch_repo="$WORK/fill-branch"
make_repo "$branch_repo"
mkdir -p "$branch_repo/.kanban/tasks"
printf '{"minTodo": 2}\n' > "$branch_repo/.kanban/board.json"
printf '["sess-a","sess-b"]\n' > "$branch_repo/.kanban/.workers.json"
git -C "$branch_repo" worktree add -q -b task/010 "$branch_repo/worktrees/010" HEAD
mkdir -p "$branch_repo/worktrees/010/.kanban/tasks"
write_card "$branch_repo/worktrees/010/.kanban/tasks/010.md" 010 backlog ""
fill_code=0
( cd "$branch_repo" && ./bin/backlog-fill.sh >"$WORK/fill16" 2>&1 ) || fill_code=$?
branch_status="$(sed -n 's/^status: *//p' "$branch_repo/worktrees/010/.kanban/tasks/010.md" | head -1)"
branch_owner="$(written_owner "$branch_repo/worktrees/010/.kanban/tasks/010.md")"
if [[ "$fill_code" == "3" ]] && [[ "$branch_status" == "todo" ]] && [[ "$branch_owner" == "sess-a" ]] &&
   grep -q "выдано: #010" "$WORK/fill16" && [[ ! -e "$branch_repo/.kanban/tasks/010.md" ]]; then
  pass "карточка только в ветке задачи выдаётся свободному исполнителю"
else
  fail "выдача из ветки: код $fill_code, status '$branch_status', owner '$branch_owner', $(cat "$WORK/fill16" 2>/dev/null)"
fi
# Статус уехал в ветку задачи, а не в основной чекаут.
if git -C "$branch_repo/worktrees/010" log --oneline -1 | grep -q "kanban(010): todo"; then
  pass "выдача из ветки коммитится в ветку задачи"
else
  fail "коммит выдачи из ветки: $(git -C "$branch_repo/worktrees/010" log --oneline -1 2>&1)"
fi

# Устаревшая копия в main не выдаёт занятую карточку: слитый снимок видит
# in-progress из дерева, а следующий кандидат уходит второму исполнителю.
stale_repo="$WORK/fill-stale"
make_repo "$stale_repo"
mkdir -p "$stale_repo/.kanban/tasks" "$stale_repo/worktrees/010/.kanban/tasks"
printf '{"minTodo": 1}\n' > "$stale_repo/.kanban/board.json"
printf '["sess-a","sess-b"]\n' > "$stale_repo/.kanban/.workers.json"
write_card "$stale_repo/.kanban/tasks/010.md" 010 backlog "" "2026-10-21T10:00:00Z"
write_card "$stale_repo/.kanban/tasks/011.md" 011 backlog "" "2026-10-21T10:00:00Z"
write_card "$stale_repo/worktrees/010/.kanban/tasks/010.md" 010 in-progress sess-a "2026-10-21T11:00:00Z"
fill_code=0
( cd "$stale_repo" && ./bin/backlog-fill.sh >"$WORK/fill17" 2>&1 ) || fill_code=$?
stale_010_status="$(sed -n 's/^status: *//p' "$stale_repo/.kanban/tasks/010.md" | head -1)"
stale_011_owner="$(written_owner "$stale_repo/.kanban/tasks/011.md")"
if [[ "$fill_code" == "0" ]] && [[ "$stale_010_status" == "backlog" ]] &&
   [[ "$stale_011_owner" == "sess-b" ]] && grep -q "выдано: #011 → sess-b" "$WORK/fill17"; then
  pass "устаревшая копия в main не выдаёт занятую карточку: занятость видна из дерева"
else
  fail "устаревший main: код $fill_code, 010 '$stale_010_status', 011 owner '$stale_011_owner', $(cat "$WORK/fill17" 2>/dev/null)"
fi

# Порченый файл дерева с чужим id не подменяет чужую карточку.
bogus_repo="$WORK/fill-bogus"
make_repo "$bogus_repo"
mkdir -p "$bogus_repo/.kanban/tasks" "$bogus_repo/worktrees/077/.kanban/tasks"
printf '{"minTodo": 1}\n' > "$bogus_repo/.kanban/board.json"
printf '["sess-a"]\n' > "$bogus_repo/.kanban/.workers.json"
write_card "$bogus_repo/.kanban/tasks/001.md" 001 backlog ""
write_card "$bogus_repo/worktrees/077/.kanban/tasks/077.md" 001 in-progress sess-a
fill_code=0
( cd "$bogus_repo" && ./bin/backlog-fill.sh >"$WORK/fill18" 2>&1 ) || fill_code=$?
bogus_owner="$(written_owner "$bogus_repo/.kanban/tasks/001.md")"
if [[ "$fill_code" == "0" ]] && [[ "$bogus_owner" == "sess-a" ]] &&
   grep -q '^status: in-progress' "$bogus_repo/worktrees/077/.kanban/tasks/077.md"; then
  pass "порченый файл дерева с чужим id не подменяет карточку"
else
  fail "порченый файл дерева: код $fill_code, owner '$bogus_owner', $(cat "$WORK/fill18" 2>/dev/null)"
fi

# Свежая копия в дереве побеждает main: в main in-progress, в дереве backlog.
fresh_repo="$WORK/fill-fresh"
make_repo "$fresh_repo"
mkdir -p "$fresh_repo/.kanban/tasks"
printf '{"minTodo": 1}\n' > "$fresh_repo/.kanban/board.json"
printf '["sess-a"]\n' > "$fresh_repo/.kanban/.workers.json"
write_card "$fresh_repo/.kanban/tasks/010.md" 010 in-progress sess-a "2026-10-21T10:00:00Z"
git -C "$fresh_repo" worktree add -q -b task/010 "$fresh_repo/worktrees/010" HEAD
mkdir -p "$fresh_repo/worktrees/010/.kanban/tasks"
write_card "$fresh_repo/worktrees/010/.kanban/tasks/010.md" 010 backlog "" "2026-10-21T11:00:00Z"
fill_code=0
( cd "$fresh_repo" && ./bin/backlog-fill.sh >"$WORK/fill19" 2>&1 ) || fill_code=$?
fresh_status="$(sed -n 's/^status: *//p' "$fresh_repo/worktrees/010/.kanban/tasks/010.md" | head -1)"
fresh_owner="$(written_owner "$fresh_repo/worktrees/010/.kanban/tasks/010.md")"
if [[ "$fill_code" == "0" ]] && [[ "$fresh_status" == "todo" ]] && [[ "$fresh_owner" == "sess-a" ]] &&
   grep -q "выдано: #010" "$WORK/fill19"; then
  pass "свежая копия в дереве побеждает устаревшую в main"
else
  fail "свежая копия в дереве: код $fill_code, status '$fresh_status', owner '$fresh_owner', $(cat "$WORK/fill19" 2>/dev/null)"
fi

# Равенство updated — в пользу дерева: main in-progress, дерево backlog.
equal_repo="$WORK/fill-equal"
make_repo "$equal_repo"
mkdir -p "$equal_repo/.kanban/tasks"
printf '{"minTodo": 1}\n' > "$equal_repo/.kanban/board.json"
printf '["sess-a"]\n' > "$equal_repo/.kanban/.workers.json"
write_card "$equal_repo/.kanban/tasks/010.md" 010 in-progress sess-a "2026-10-21T10:00:00Z"
git -C "$equal_repo" worktree add -q -b task/010 "$equal_repo/worktrees/010" HEAD
mkdir -p "$equal_repo/worktrees/010/.kanban/tasks"
write_card "$equal_repo/worktrees/010/.kanban/tasks/010.md" 010 backlog "" "2026-10-21T10:00:00Z"
fill_code=0
( cd "$equal_repo" && ./bin/backlog-fill.sh >"$WORK/fill20" 2>&1 ) || fill_code=$?
equal_status="$(sed -n 's/^status: *//p' "$equal_repo/worktrees/010/.kanban/tasks/010.md" | head -1)"
equal_owner="$(written_owner "$equal_repo/worktrees/010/.kanban/tasks/010.md")"
if [[ "$fill_code" == "0" ]] && [[ "$equal_status" == "todo" ]] && [[ "$equal_owner" == "sess-a" ]] &&
   grep -q "выдано: #010" "$WORK/fill20"; then
  pass "при равном updated выигрывает копия из дерева"
else
  fail "равенство updated: код $fill_code, status '$equal_status', owner '$equal_owner', $(cat "$WORK/fill20" 2>/dev/null)"
fi

echo "== task-assign: асайн конкретной карточки самому свободному"

# Карточка асайна и «нагрузка» считаются по слитому снимку доски: у w1 две
# карточки в конвейере, у w2 ни одной — свободнее w2, хотя в пуле он второй.
assign_repo="$WORK/assign-load"
make_repo "$assign_repo"
mkdir -p "$assign_repo/.kanban/tasks"
printf '["w1","w2"]\n' > "$assign_repo/.kanban/.workers.json"
write_card "$assign_repo/.kanban/tasks/001.md" 001 in-review w1
write_card "$assign_repo/.kanban/tasks/002.md" 002 testing w1
write_card "$assign_repo/.kanban/tasks/010.md" 010 backlog ""
assign_code=0
( cd "$assign_repo" && ./bin/task-assign.sh 010 >"$WORK/assign1" 2>&1 ) || assign_code=$?
assign_owner="$(written_owner "$assign_repo/.kanban/tasks/010.md")"
if [[ "$assign_code" == "0" ]] && [[ "$assign_owner" == "w2" ]] &&
   grep -q "исполнитель: w2" "$WORK/assign1" && grep -q "нагрузки:" "$WORK/assign1"; then
  pass "самый свободный выбирается по нагрузке, а не по порядку пула"
else
  fail "нагрузка: код $assign_code, owner '$assign_owner', $(cat "$WORK/assign1" 2>/dev/null)"
fi

# Равенство нагрузки решает порядок пула: у обоих по одной карточке в конвейере.
tie_repo="$WORK/assign-tie"
make_repo "$tie_repo"
mkdir -p "$tie_repo/.kanban/tasks"
printf '["w1","w2"]\n' > "$tie_repo/.kanban/.workers.json"
write_card "$tie_repo/.kanban/tasks/001.md" 001 in-review w1
write_card "$tie_repo/.kanban/tasks/002.md" 002 testing w2
write_card "$tie_repo/.kanban/tasks/010.md" 010 backlog ""
assign_code=0
( cd "$tie_repo" && ./bin/task-assign.sh 010 >"$WORK/assign2" 2>&1 ) || assign_code=$?
tie_owner="$(written_owner "$tie_repo/.kanban/tasks/010.md")"
if [[ "$assign_code" == "0" ]] && [[ "$tie_owner" == "w1" ]]; then
  pass "при равной нагрузке асайн уходит первому по .workers.json"
else
  fail "равенство нагрузок: код $assign_code, owner '$tie_owner', $(cat "$WORK/assign2" 2>/dev/null)"
fi

# Занятый (есть in-progress) не выбирается, даже если нагрузка у него меньше:
# w1 занят (1 карточка в конвейере), w2 свободен, но нагружен (2) — асайн w2.
busy_repo="$WORK/assign-busy"
make_repo "$busy_repo"
mkdir -p "$busy_repo/.kanban/tasks"
printf '["w1","w2"]\n' > "$busy_repo/.kanban/.workers.json"
write_card "$busy_repo/.kanban/tasks/001.md" 001 in-progress w1
write_card "$busy_repo/.kanban/tasks/002.md" 002 in-review w2
write_card "$busy_repo/.kanban/tasks/003.md" 003 testing w2
write_card "$busy_repo/.kanban/tasks/010.md" 010 backlog ""
assign_code=0
( cd "$busy_repo" && ./bin/task-assign.sh 010 >"$WORK/assign3" 2>&1 ) || assign_code=$?
busy_owner="$(written_owner "$busy_repo/.kanban/tasks/010.md")"
if [[ "$assign_code" == "0" ]] && [[ "$busy_owner" == "w2" ]] &&
   grep -q "занят: есть in-progress" "$WORK/assign3"; then
  pass "занятый исполнитель не выбирается"
else
  fail "занятый: код $assign_code, owner '$busy_owner', $(cat "$WORK/assign3" 2>/dev/null)"
fi

# Все заняты — асайн отклоняется, карточка остаётся в backlog с пустым владельцем.
allbusy_repo="$WORK/assign-allbusy"
make_repo "$allbusy_repo"
mkdir -p "$allbusy_repo/.kanban/tasks"
printf '["w1","w2"]\n' > "$allbusy_repo/.kanban/.workers.json"
write_card "$allbusy_repo/.kanban/tasks/001.md" 001 in-progress w1
write_card "$allbusy_repo/.kanban/tasks/002.md" 002 in-progress w2
write_card "$allbusy_repo/.kanban/tasks/010.md" 010 backlog ""
assign_before="$(cksum "$allbusy_repo/.kanban/tasks/010.md")"
assign_code=0
( cd "$allbusy_repo" && ./bin/task-assign.sh 010 >"$WORK/assign4" 2>&1 ) || assign_code=$?
assign_after="$(cksum "$allbusy_repo/.kanban/tasks/010.md")"
if [[ "$assign_code" == "4" ]] && [[ "$assign_before" == "$assign_after" ]] &&
   grep -q "все заняты" "$WORK/assign4"; then
  pass "все заняты — код 4, карточка осталась в backlog"
else
  fail "все заняты: код $assign_code, $(cat "$WORK/assign4" 2>/dev/null)"
fi

# Пустой пул (нет ни .workers.json, ни .watcher-roles.json) — код 4 с подсказкой,
# даже когда в доске есть владельцы карточек: асайн не должен уходить им, а
# проверка занятости не должна молча отключаться.
emptypool_repo="$WORK/assign-emptypool"
make_repo "$emptypool_repo"
mkdir -p "$emptypool_repo/.kanban/tasks"
write_card "$emptypool_repo/.kanban/tasks/001.md" 001 in-progress w1
write_card "$emptypool_repo/.kanban/tasks/010.md" 010 backlog ""
pool_before="$(cksum "$emptypool_repo/.kanban/tasks/010.md")"
assign_code=0
( cd "$emptypool_repo" && ./bin/task-assign.sh 010 >"$WORK/assign14" 2>&1 ) || assign_code=$?
pool_after="$(cksum "$emptypool_repo/.kanban/tasks/010.md")"
if [[ "$assign_code" == "4" ]] && [[ "$pool_before" == "$pool_after" ]] &&
   grep -q "пул исполнителей пуст" "$WORK/assign14"; then
  pass "пустой пул — код 4, карточка не меняется"
else
  fail "пустой пул: код $assign_code, $(cat "$WORK/assign14" 2>/dev/null)"
fi
# Тот же случай, когда пул есть, но пустой: `.workers.json` = [].
printf '[]\n' > "$emptypool_repo/.kanban/.workers.json"
assign_code=0
( cd "$emptypool_repo" && ./bin/task-assign.sh 010 >"$WORK/assign15" 2>&1 ) || assign_code=$?
if [[ "$assign_code" == "4" ]] && grep -q "пул исполнителей пуст" "$WORK/assign15" &&
   [[ "$(written_owner "$emptypool_repo/.kanban/tasks/010.md")" == "" ]]; then
  pass "пустой .workers.json = [] — код 4, асайна занятому нет"
else
  fail "пустой []: код $assign_code, $(cat "$WORK/assign15" 2>/dev/null)"
fi

# Карточка в рабочем дереве: асайн и коммит уходят в ветку задачи, main не тронут.
tree_assign_repo="$WORK/assign-tree"
make_repo "$tree_assign_repo"
mkdir -p "$tree_assign_repo/.kanban/tasks"
printf '["w1"]\n' > "$tree_assign_repo/.kanban/.workers.json"
git -C "$tree_assign_repo" worktree add -q -b task/030 "$tree_assign_repo/worktrees/030" HEAD
mkdir -p "$tree_assign_repo/worktrees/030/.kanban/tasks"
write_card "$tree_assign_repo/worktrees/030/.kanban/tasks/030.md" 030 backlog ""
assign_code=0
( cd "$tree_assign_repo" && ./bin/task-assign.sh 030 >"$WORK/assign5" 2>&1 ) || assign_code=$?
tree_status="$(written_field "$tree_assign_repo/worktrees/030/.kanban/tasks/030.md" status)"
tree_owner="$(written_owner "$tree_assign_repo/worktrees/030/.kanban/tasks/030.md")"
if [[ "$assign_code" == "0" ]] && [[ "$tree_status" == "todo" ]] && [[ "$tree_owner" == "w1" ]] &&
   [[ ! -e "$tree_assign_repo/.kanban/tasks/030.md" ]] &&
   git -C "$tree_assign_repo/worktrees/030" log --oneline -1 | grep -q "kanban(030): todo"; then
  pass "карточка в рабочем дереве: асайн и коммит в ветке задачи"
else
  fail "асайн в дереве: код $assign_code, status '$tree_status', owner '$tree_owner', $(cat "$WORK/assign5" 2>/dev/null)"
fi

# --unassign: из todo возвращает в backlog и снимает владельца и роль.
unassign_repo="$WORK/assign-unassign"
make_repo "$unassign_repo"
mkdir -p "$unassign_repo/.kanban/tasks"
printf '["w1"]\n' > "$unassign_repo/.kanban/.workers.json"
write_card "$unassign_repo/.kanban/tasks/040.md" 040 todo w1 "" worker
assign_code=0
( cd "$unassign_repo" && ./bin/task-assign.sh 040 --unassign >"$WORK/assign6" 2>&1 ) || assign_code=$?
un_status="$(written_field "$unassign_repo/.kanban/tasks/040.md" status)"
un_owner="$(written_owner "$unassign_repo/.kanban/tasks/040.md")"
un_role="$(written_field "$unassign_repo/.kanban/tasks/040.md" role)"
if [[ "$assign_code" == "0" ]] && [[ "$un_status" == "backlog" ]] &&
   [[ "$un_owner" == "" ]] && [[ "$un_role" == "" ]]; then
  pass "--unassign возвращает карточку в backlog и снимает владельца и роль"
else
  fail "unassign: код $assign_code, status '$un_status', owner '$un_owner', role '$un_role'"
fi

# --unassign из in-progress — отказ, карточка не меняется.
write_card "$unassign_repo/.kanban/tasks/041.md" 041 in-progress w1 "" worker
un_before="$(cksum "$unassign_repo/.kanban/tasks/041.md")"
assign_code=0
( cd "$unassign_repo" && ./bin/task-assign.sh 041 --unassign >"$WORK/assign7" 2>&1 ) || assign_code=$?
un_after="$(cksum "$unassign_repo/.kanban/tasks/041.md")"
if [[ "$assign_code" == "3" ]] && [[ "$un_before" == "$un_after" ]] &&
   grep -q "уже взяли в работу" "$WORK/assign7"; then
  pass "--unassign из in-progress — код 3 и карточка не меняется"
else
  fail "unassign из in-progress: код $assign_code, $(cat "$WORK/assign7" 2>/dev/null)"
fi

# --dry-run ничего не меняет и печатает таблицу нагрузок.
dry_repo="$WORK/assign-dry"
make_repo "$dry_repo"
mkdir -p "$dry_repo/.kanban/tasks"
printf '["w1","w2"]\n' > "$dry_repo/.kanban/.workers.json"
write_card "$dry_repo/.kanban/tasks/001.md" 001 testing w1
write_card "$dry_repo/.kanban/tasks/050.md" 050 backlog ""
dry_before="$(cksum "$dry_repo/.kanban/tasks/050.md"; cd "$dry_repo" && git status --porcelain)"
assign_code=0
( cd "$dry_repo" && ./bin/task-assign.sh 050 --dry-run >"$WORK/assign8" 2>&1 ) || assign_code=$?
dry_after="$(cksum "$dry_repo/.kanban/tasks/050.md"; cd "$dry_repo" && git status --porcelain)"
if [[ "$assign_code" == "0" ]] && [[ "$dry_before" == "$dry_after" ]] &&
   grep -q "выдал бы: #050 → w2" "$WORK/assign8" && grep -q "w1: в конвейере 1" "$WORK/assign8"; then
  pass "--dry-run печатает таблицу нагрузок и ничего не меняет"
else
  fail "dry-run: код $assign_code, $(cat "$WORK/assign8" 2>/dev/null)"
fi

# Пул: fallback на .watcher-roles.json; битый .workers.json — код 1.
fallback_assign_repo="$WORK/assign-fallback"
make_repo "$fallback_assign_repo"
mkdir -p "$fallback_assign_repo/.kanban/tasks"
printf '{"worker":"w-z","reviewer":"r1"}\n' > "$fallback_assign_repo/.kanban/.watcher-roles.json"
write_card "$fallback_assign_repo/.kanban/tasks/060.md" 060 backlog ""
assign_code=0
( cd "$fallback_assign_repo" && ./bin/task-assign.sh 060 >"$WORK/assign9" 2>&1 ) || assign_code=$?
fallback_assign_owner="$(written_owner "$fallback_assign_repo/.kanban/tasks/060.md")"
if [[ "$assign_code" == "0" ]] && [[ "$fallback_assign_owner" == "w-z" ]]; then
  pass "без .workers.json асайн идёт worker из .watcher-roles.json"
else
  fail "fallback асайна: код $assign_code, owner '$fallback_assign_owner', $(cat "$WORK/assign9" 2>/dev/null)"
fi
printf '["w1" "w2"]\n' > "$fallback_assign_repo/.kanban/.workers.json"
write_card "$fallback_assign_repo/.kanban/tasks/061.md" 061 backlog ""
assign_code=0
( cd "$fallback_assign_repo" && ./bin/task-assign.sh 061 >"$WORK/assign10" 2>&1 ) || assign_code=$?
if [[ "$assign_code" == "1" ]] && grep -q "workers.json" "$WORK/assign10"; then
  pass "битый .workers.json — код 1"
else
  fail "битый пул асайна: код $assign_code, $(cat "$WORK/assign10" 2>/dev/null)"
fi

# Карточка не найдена и карточка не в backlog — код 3 с внятным текстом.
status_repo="$WORK/assign-status"
make_repo "$status_repo"
mkdir -p "$status_repo/.kanban/tasks"
printf '["w1"]\n' > "$status_repo/.kanban/.workers.json"
write_card "$status_repo/.kanban/tasks/070.md" 070 todo "" ""
assign_code=0
( cd "$status_repo" && ./bin/task-assign.sh 070 >"$WORK/assign11" 2>&1 ) || assign_code=$?
status_070_before="$(cksum "$status_repo/.kanban/tasks/070.md")"
assign_code2=0
( cd "$status_repo" && ./bin/task-assign.sh 999 >"$WORK/assign12" 2>&1 ) || assign_code2=$?
status_070_after="$(cksum "$status_repo/.kanban/tasks/070.md")"
if [[ "$assign_code" == "3" ]] && grep -q "только из backlog" "$WORK/assign11" &&
   [[ "$assign_code2" == "3" ]] && grep -q "не найдена" "$WORK/assign12" &&
   [[ "$status_070_before" == "$status_070_after" ]]; then
  pass "карточка не из backlog и несуществующая — код 3"
else
  fail "статусы асайна: код $assign_code/код $assign_code2, $(cat "$WORK/assign11" "$WORK/assign12" 2>/dev/null | tr '\n' ' ')"
fi

# Системный bash 3.2 (на macOS это /bin/bash): скрипт должен работать под ним.
write_card "$assign_repo/.kanban/tasks/011.md" 011 backlog ""
if [[ -x /bin/bash ]]; then
  assign_code=0
  ( cd "$assign_repo" && /bin/bash ./bin/task-assign.sh 011 --dry-run >"$WORK/assign13" 2>&1 ) || assign_code=$?
  if [[ "$assign_code" == "0" ]]; then
    pass "task-assign работает под системным /bin/bash"
  else
    fail "task-assign под /bin/bash: код $assign_code, $(cat "$WORK/assign13" 2>/dev/null)"
  fi
fi

echo "== локаль C.UTF-8: мультибайт рядом с переменной и код возврата"

# Класс бага #056: в локали C.UTF-8 системный bash 3.2 съедает мультибайт,
# стоящий сразу после небраced-переменной (пример: "$title" и сразу «), и
# падает с unbound variable. Сканируем статически: такого соседства в bin/*.sh
# быть не должно. Образец намеренно НЕ пишем в комментарии — иначе сканер
# поймает сам себя.
if LC_ALL=C grep -nE '\$([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])[^ -~]' "$ROOT"/bin/*.sh >"$WORK/locale-scan" 2>&1; then
  fail "мультибайт сразу после небраced-переменной: $(tr '\n' ' ' < "$WORK/locale-scan")"
else
  pass "в bin/*.sh нет мультибайта сразу после небраced-переменной"
fi

# Один и тот же стенд прогоняем под C и C.UTF-8: код и вывод должны совпадать.
# До #056 под C.UTF-8 асайн падал на подписи карточки — и возвращал 0, потому
# что EXIT-ловушка затирала статус.
locale_repo="$WORK/assign-locale"
make_repo "$locale_repo"
mkdir -p "$locale_repo/.kanban/tasks"
printf '["w1","w2"]\n' > "$locale_repo/.kanban/.workers.json"
write_card "$locale_repo/.kanban/tasks/080.md" 080 backlog ""
# Название с «ёлочками»: подпись карточки собирается из заголовка, и раньше
# именно на ней ломался парсер.
awk 'BEGIN { done = 0 }
     done == 0 && /^title:/ { print "title: Задача «на выдачу»"; done = 1; next }
     { print }' "$locale_repo/.kanban/tasks/080.md" > "$locale_repo/.kanban/tasks/080.md.tmp"
mv "$locale_repo/.kanban/tasks/080.md.tmp" "$locale_repo/.kanban/tasks/080.md"
write_card "$locale_repo/.kanban/tasks/081.md" 081 todo ""
locale_busy="$WORK/assign-locale-busy"
make_repo "$locale_busy"
mkdir -p "$locale_busy/.kanban/tasks"
printf '["w1"]\n' > "$locale_busy/.kanban/.workers.json"
write_card "$locale_busy/.kanban/tasks/001.md" 001 in-progress w1
write_card "$locale_busy/.kanban/tasks/082.md" 082 backlog ""

locale_run() { # имя-варианта каталог локалl id [аргументы…]
  local label="$1" repo="$2" loc="$3" id="$4"
  shift 4
  local code=0
  ( cd "$repo" && LC_ALL="$loc" ./bin/task-assign.sh "$id" "$@" >"$WORK/locale-$label" 2>&1 ) || code=$?
  printf '%s' "$code"
}

locale_case() { # описание id ожидаемый-код каталог [аргументы…]
  local what="$1" id="$2" want="$3" repo="$4"
  shift 4
  local code_c code_utf
  code_c="$(locale_run "c-$id" "$repo" C "$id" "$@")"
  code_utf="$(locale_run "utf-$id" "$repo" C.UTF-8 "$id" "$@")"
  if [[ "$code_c" == "$want" ]] && [[ "$code_utf" == "$want" ]]; then
    pass "$what: код $want под C и C.UTF-8"
  else
    fail "$what: под C код $code_c, под C.UTF-8 код $code_utf (ждали $want)"
  fi
  if cmp -s "$WORK/locale-c-$id" "$WORK/locale-utf-$id"; then
    pass "$what: вывод под C и C.UTF-8 совпадает"
  else
    fail "$what: вывод под локалями разный: $(diff "$WORK/locale-c-$id" "$WORK/locale-utf-$id" 2>&1 | head -4 | tr '\n' ' ')"
  fi
}

locale_case "асайн --dry-run" 080 0 "$locale_repo" --dry-run
locale_case "карточка не в backlog" 081 3 "$locale_repo"
locale_case "несуществующая карточка" 999 3 "$locale_repo"
locale_case "все заняты" 082 4 "$locale_busy"

# Подпись карточки не потерялась: заголовок с «ёлочками» доходит до плана.
if grep -q "«на выдачу»" "$WORK/locale-utf-080"; then
  pass "подпись карточки с мультибайтом печатается под C.UTF-8"
else
  fail "подпись карточки под C.UTF-8: $(cat "$WORK/locale-utf-080" 2>/dev/null | tr '\n' ' ')"
fi

# Остальные скрипты набора под UTF-8 локалью: не падают и не врут кодом.
locale_ok() { # описание ожидаемый-код команда…
  local what="$1" want="$2"
  shift 2
  local code=0
  "$@" >"$WORK/locale-misc" 2>&1 || code=$?
  if [[ "$code" == "$want" ]]; then
    pass "$what под C.UTF-8: код $want"
  else
    fail "$what под C.UTF-8: код $code, $(head -3 "$WORK/locale-misc" 2>/dev/null | tr '\n' ' ')"
  fi
}

locale_ok "backlog-fill --dry-run" 0 env LC_ALL=C.UTF-8 bash -c 'cd "$1" && ./bin/backlog-fill.sh --dry-run' _ "$locale_repo"
locale_ok "backlog-fill с битым --min" 2 env LC_ALL=C.UTF-8 bash -c 'cd "$1" && ./bin/backlog-fill.sh --min abc' _ "$locale_repo"
locale_ok "task-assign --help" 0 env LC_ALL=C.UTF-8 "$ROOT/bin/task-assign.sh" --help
locale_ok "task-move --help" 0 env LC_ALL=C.UTF-8 "$ROOT/bin/task-move.sh" --help
locale_ok "task-new --help" 0 env LC_ALL=C.UTF-8 "$ROOT/bin/task-new.sh" --help
if [[ -x "$ROOT/bin/node.sh" ]]; then
  locale_ok "board-status" 0 env LC_ALL=C.UTF-8 bash -c 'cd "$1" && ./bin/board-status.sh' _ "$ROOT"
fi

echo "== .gitignore закрывает служебные файлы доски"
for path in .kanban/.watcher-state.json .kanban/.watcher-roles.json .kanban/.watcher-pending.json .kanban/.workers.json .kanban/worktrees.json worktrees/007; do
  if git -C "$ROOT" check-ignore -q "$path"; then
    pass "служебный путь игнорируется: $path"
  else
    fail "не игнорируется: $path"
  fi
done
for path in .kanban/board.json .kanban/specs/001-backlog.md .kanban/tasks/README.md; do
  if git -C "$ROOT" check-ignore -q "$path"; then
    fail "в .gitignore лишнее: $path"
  else
    pass "рабочий путь виден git: $path"
  fi
done

echo "== коммит задачи: правило сообщения, ключ трекера, закрытый ready → merged"
commit_repo="$WORK/commit"
make_repo "$commit_repo"
( cd "$commit_repo" && ./bin/task-new.sh "Починить экспорт QR" --owner sess-test >/dev/null 2>&1 )
for step in in-progress in-review testing ready; do
  ( cd "$commit_repo/worktrees/001" && ./bin/task-move.sh 001 "$step" --owner sess-test >/dev/null 2>&1 )
done
if grep -q '^status: ready' "$commit_repo/worktrees/001/.kanban/tasks/001.md"; then
  pass "карточка доведена до ready в ветке задачи"
else
  fail "статус в ветке: $(grep '^status:' "$commit_repo/worktrees/001/.kanban/tasks/001.md")"
fi
if ( cd "$commit_repo/worktrees/001" && ./bin/task-move.sh 001 merged >"$WORK/out10" 2>&1 ); then
  fail "task-move не должен пускать ready → merged"
else
  if grep -q "task-commit.sh" "$WORK/out10"; then
    pass "ready → merged закрыт и указывает на task-commit.sh"
  else
    fail "сообщение отказа: $(cat "$WORK/out10")"
  fi
fi
dry="$(cd "$commit_repo" && ./bin/task-commit.sh 001 --message "Починить экспорт QR" --dry-run 2>&1)"
if [[ "$dry" == *"[001] Починить экспорт QR"* ]]; then
  pass "ветка task/001 → короткое имя 001"
else
  fail "dry-run: $dry"
fi
( cd "$commit_repo" && git branch release/NJ-001 task/001 >/dev/null 2>&1 )
dry_key="$(cd "$commit_repo" && ./bin/task-commit.sh 001 --branch release/NJ-001 --dry-run 2>&1)"
if [[ "$dry_key" == *"[NJ-001] Починить экспорт QR"* ]]; then
  pass "ветка release/NJ-001 → короткое имя NJ-001"
else
  fail "dry-run по ключу трекера: $dry_key"
fi
if ( cd "$commit_repo" && ./bin/task-commit.sh 001 --message "Починить экспорт QR" >"$WORK/out11" 2>&1 ); then
  subject="$(git -C "$commit_repo" log --merges -1 --pretty=%s)"
  if [[ "$subject" == "[001] Починить экспорт QR" ]]; then
    pass "merge-коммит с сообщением по правилу"
  else
    fail "сообщение коммита: $subject"
  fi
  if grep -q '^status: merged' "$commit_repo/.kanban/tasks/001.md"; then
    pass "карточка в основном чекауте стала merged"
  else
    fail "статус: $(grep '^status:' "$commit_repo/.kanban/tasks/001.md")"
  fi
  if grep -q "пуш делает человек" "$WORK/out11"; then
    pass "скрипт напоминает, что пуш делает человек"
  else
    fail "нет напоминания про пуш"
  fi
else
  fail "task-commit упал: $(cat "$WORK/out11")"
fi
if ( cd "$commit_repo" && ./bin/task-commit.sh 001 >"$WORK/out12" 2>&1 ); then
  fail "повторный коммит уже влитой задачи не должен проходить"
else
  if grep -q "уже влита" "$WORK/out12"; then
    pass "повторный коммит отвергнут"
  else
    fail "сообщение: $(cat "$WORK/out12")"
  fi
fi

echo "== --no-merge: задача, работа по которой уже в main"
nomerge_repo="$WORK/nomerge"
make_repo "$nomerge_repo"
( cd "$nomerge_repo" && ./bin/task-new.sh "Работа прямо в main" --no-worktree --owner sess-test >/dev/null 2>&1 )
for step in in-progress in-review testing ready; do
  ( cd "$nomerge_repo" && ./bin/task-move.sh 001 "$step" --owner sess-test --role worker >/dev/null 2>&1 )
done
if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 >"$WORK/out25" 2>&1 ); then
  fail "слияние без ветки не должно проходить"
else
  if grep -q -- "--no-merge" "$WORK/out25"; then
    pass "отсутствие ветки подсказывает --no-merge"
  else
    fail "сообщение: $(cat "$WORK/out25")"
  fi
fi
if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 --no-merge >"$WORK/out26" 2>&1 ); then
  fail "--no-merge без причины не должен проходить"
else
  if grep -q "требует --reason" "$WORK/out26"; then
    pass "--no-merge требует причину"
  else
    fail "сообщение: $(cat "$WORK/out26")"
  fi
fi
# Забытое значение не должно съедать следующий флаг: --dry-run обязан остаться флагом.
if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 --no-merge --reason --dry-run >"$WORK/out33" 2>&1 ); then
  fail "забытое значение --reason не должно закрывать карточку"
else
  if grep -q "похоже, текст забыт" "$WORK/out33"; then
    pass "забытое значение --reason отвергнуто"
  else
    fail "сообщение: $(cat "$WORK/out33")"
  fi
fi
if grep -q '^status: ready' "$nomerge_repo/.kanban/tasks/001.md"; then
  pass "после отказа карточка осталась в ready"
else
  fail "статус: $(grep '^status:' "$nomerge_repo/.kanban/tasks/001.md")"
fi
if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 --message --dry-run >"$WORK/out34" 2>&1 ); then
  fail "--message с забытым значением не должен сливать"
else
  if grep -q "похоже, текст забыт" "$WORK/out34"; then
    pass "--message с забытым значением отвергнут"
  else
    fail "сообщение: $(cat "$WORK/out34")"
  fi
fi
# Контроль: форма ФЛАГ=ЗНАЧЕНИЕ пропускает значение, начинающееся с дефиса.
if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 --no-merge --reason=--dry-run --dry-run >"$WORK/out35" 2>&1 ); then
  if grep -q "слияния не будет" "$WORK/out35" && grep -q "причина: --dry-run" "$WORK/out35" &&
     grep -q '^status: ready' "$nomerge_repo/.kanban/tasks/001.md"; then
    pass "значение с дефисом проходит формой ФЛАГ=ЗНАЧЕНИЕ"
  else
    fail "контроль: $(cat "$WORK/out35")"
  fi
else
  fail "контроль упал: $(cat "$WORK/out35")"
fi

dry_nomerge="$(cd "$nomerge_repo" && ./bin/task-commit.sh 001 --no-merge --reason "работа уже в main" --dry-run 2>&1)"
if [[ "$dry_nomerge" == *"слияния не будет"* && "$dry_nomerge" == *"работа уже в main"* && "$dry_nomerge" != *"сообщение коммита"* ]]; then
  pass "dry-run честно говорит, что слияния не будет"
else
  fail "dry-run в режиме --no-merge: $dry_nomerge"
fi
if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 --no-merge --reason "работа уже в main: правки в 9c213a0" >"$WORK/out27" 2>&1 ); then
  if grep -q '^status: merged' "$nomerge_repo/.kanban/tasks/001.md" && grep -q "закрыто без слияния" "$nomerge_repo/.kanban/tasks/001.md"; then
    pass "--no-merge закрывает карточку и пишет причину"
  else
    fail "статус или причина в карточке не записаны"
  fi
  if [[ -z "$(git -C "$nomerge_repo" log --merges --oneline)" ]]; then
    pass "при --no-merge слияния не было"
  else
    fail "появился merge-коммит"
  fi
else
  fail "--no-merge упал: $(cat "$WORK/out27")"
fi

if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 --reason "не к месту" >"$WORK/out29" 2>&1 ); then
  fail "--reason без --no-merge не должен проходить"
else
  if grep -q "только с --no-merge" "$WORK/out29"; then
    pass "--reason без --no-merge отвергнут"
  else
    fail "сообщение: $(cat "$WORK/out29")"
  fi
fi
if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 --no-merge --reason "" >"$WORK/out30" 2>&1 ); then
  fail "пустая причина не должна проходить"
else
  if grep -q "требует --reason" "$WORK/out30"; then
    pass "пустая причина отвергнута без bash-ошибки"
  else
    fail "сообщение: $(cat "$WORK/out30")"
  fi
fi
if ( cd "$nomerge_repo" && ./bin/task-commit.sh 001 --no-merge --reason "   " >"$WORK/out31" 2>&1 ); then
  fail "причина из пробелов не должна проходить"
else
  if grep -q "требует --reason" "$WORK/out31"; then
    pass "причина из пробелов отвергнута"
  else
    fail "сообщение: $(cat "$WORK/out31")"
  fi
fi

# Пробельное сообщение не должно давать коммит с пустым subject.
blank_repo="$WORK/blankmessage"
make_repo "$blank_repo"
( cd "$blank_repo" && ./bin/task-new.sh "Заголовок из карточки" --owner sess-test >/dev/null 2>&1 )
for step in in-progress in-review testing ready; do
  ( cd "$blank_repo/worktrees/001" && ./bin/task-move.sh 001 "$step" --owner sess-test --role worker >/dev/null 2>&1 )
done
if ( cd "$blank_repo" && ./bin/task-commit.sh 001 --message="   " >"$WORK/out49" 2>&1 ); then
  fail "пробельное сообщение не должно сливать задачу"
else
  if grep -q "состоит из пробелов" "$WORK/out49"; then
    pass "пробельное --message отвергнуто, как и пробельная причина"
  else
    fail "сообщение: $(cat "$WORK/out49")"
  fi
fi
if ( cd "$blank_repo" && ./bin/task-commit.sh 001 --message="" >"$WORK/out52" 2>&1 ); then
  subject="$(git -C "$blank_repo" log --merges -1 --pretty=%s)"
  if [[ "$subject" == *"Заголовок из карточки"* ]]; then
    pass "пустое --message берёт заголовок карточки"
  else
    fail "subject: $subject"
  fi
else
  fail "task-commit упал на пустом сообщении: $(cat "$WORK/out52")"
fi

# Пробельный статус не должен мешать слиянию: task-move.sh его терпит, значит и
# task-commit.sh обязан (расхождение между скриптами и было предметом карточки).
trim_repo="$WORK/trimstatus"
make_repo "$trim_repo"
mkdir -p "$trim_repo/.kanban/tasks"
printf -- "---\nid: \"001\"\ntitle: Пробел в кавычках\nstatus: \"ready \"\n---\n" > "$trim_repo/.kanban/tasks/001.md"
printf -- "---\nid: \"002\"\ntitle: Пробел вне кавычек\nstatus: ready \n---\n" > "$trim_repo/.kanban/tasks/002.md"
if ( cd "$trim_repo" && ./bin/task-commit.sh 001 --no-merge --reason "проба" >"$WORK/out50" 2>&1 ); then
  if grep -q '^status: merged' "$trim_repo/.kanban/tasks/001.md"; then
    pass "статус ready с хвостовым пробелом в кавычках сливается"
  else
    fail "карточка не стала merged"
  fi
else
  fail "статус с пробелом в кавычках: $(head -1 "$WORK/out50")"
fi
if ( cd "$trim_repo" && ./bin/task-commit.sh 002 --no-merge --reason "проба" >"$WORK/out51" 2>&1 ); then
  if grep -q '^status: merged' "$trim_repo/.kanban/tasks/002.md"; then
    pass "статус ready с хвостовым пробелом вне кавычек сливается"
  else
    fail "карточка не стала merged"
  fi
else
  fail "статус с пробелом вне кавычек: $(head -1 "$WORK/out51")"
fi

# Ветка уже влита: слияния и коммита не будет, но карточка закрывается честно.
ancestor_repo="$WORK/ancestor"
make_repo "$ancestor_repo"
( cd "$ancestor_repo" && ./bin/task-new.sh "Уже влита" --owner sess-test >/dev/null 2>&1 )
( cd "$ancestor_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-test --role worker >/dev/null 2>&1 )
for step in in-review testing ready; do
  ( cd "$ancestor_repo/worktrees/001" && ./bin/task-move.sh 001 "$step" >/dev/null 2>&1 )
done
git -C "$ancestor_repo" merge --no-ff task/001 -m "ручное слияние" >/dev/null 2>&1
if ( cd "$ancestor_repo" && ./bin/task-commit.sh 001 --dry-run >"$WORK/out53" 2>&1 ); then
  if grep -q "слияния не будет" "$WORK/out53" && ! grep -q "сообщение коммита" "$WORK/out53"; then
    pass "сухой прогон не обещает коммит для уже влитой ветки"
  else
    fail "dry-run: $(tr '\n' ' ' < "$WORK/out53")"
  fi
else
  fail "dry-run упал: $(cat "$WORK/out53")"
fi
# Коммит самой карточки при смене статуса — законный; слияния быть не должно.
before_merges="$(git -C "$ancestor_repo" log --merges --oneline | wc -l | tr -d ' ')"
if ( cd "$ancestor_repo" && ./bin/task-commit.sh 001 >"$WORK/out54" 2>&1 ); then
  after_merges="$(git -C "$ancestor_repo" log --merges --oneline | wc -l | tr -d ' ')"
  if [[ "$before_merges" == "$after_merges" ]] && grep -q '^status: merged' "$ancestor_repo/.kanban/tasks/001.md"; then
    pass "уже влитая ветка закрывает карточку без коммита-слияния"
  else
    fail "merge-коммитов $before_merges → $after_merges"
  fi
else
  fail "task-commit упал: $(cat "$WORK/out54")"
fi
if ( cd "$ancestor_repo" && ./bin/task-commit.sh 001 --no-merge --message "лишнее" --reason "проба" >"$WORK/out55" 2>&1 ); then
  fail "--message вместе с --no-merge принят молча"
else
  if grep -q "никуда не пойдёт" "$WORK/out55"; then
    pass "--message с --no-merge отвергнут"
  else
    fail "сообщение: $(cat "$WORK/out55")"
  fi
fi

branch_repo="$WORK/branchguess"
make_repo "$branch_repo"
( cd "$branch_repo" && ./bin/task-new.sh "Обычная задача с веткой" --owner sess-test >/dev/null 2>&1 )
for step in in-progress in-review testing ready; do
  ( cd "$branch_repo/worktrees/001" && ./bin/task-move.sh 001 "$step" --owner sess-test --role worker >/dev/null 2>&1 )
done
if ( cd "$branch_repo" && ./bin/task-commit.sh 001 --no-merge --reason "проверка" >"$WORK/out28" 2>&1 ); then
  fail "--no-merge не должен работать при существующей ветке"
else
  if grep -q "существует" "$WORK/out28"; then
    pass "--no-merge отвергает существующую ветку задачи"
  else
    fail "сообщение: $(cat "$WORK/out28")"
  fi
fi
# --branch не должен прятать нес слитую ветку задачи от проверки.
if ( cd "$branch_repo" && ./bin/task-commit.sh 001 --no-merge --reason "уже в main" --branch task/опечатка >"$WORK/out32" 2>&1 ); then
  fail "--branch не должен обходить проверку ветки задачи"
else
  if grep -q "task/001 существует" "$WORK/out32"; then
    pass "--no-merge видит ветку задачи и при чужом --branch"
  else
    fail "сообщение: $(cat "$WORK/out32")"
  fi
fi
dry_nomerge_branch="$(cd "$branch_repo" && ./bin/task-commit.sh 001 --no-merge --reason "проверка" --branch task/опечатка --dry-run 2>&1)"
if [[ "$dry_nomerge_branch" == *"task/001 существует"* ]]; then
  pass "dry-run тоже видит ветку задачи при чужом --branch"
else
  fail "dry-run: $dry_nomerge_branch"
fi

echo "== расход токенов и защита от перехвата задачи"
usage_home="$WORK/usage-home"
mkdir -p "$usage_home/storages/session_projcache/sessions"
for session_id in sess-test sess-owner sess-reviewer; do
  printf '%s\n' '{"version":1,"record":{"rows":{"tokenUsage":{"seq":7,"val":{"totals":{"uncachedInputTokens":1000,"outputTokens":2000,"cacheReadTokens":3000,"cacheWriteTokens":0}}}}}}' \
    > "$usage_home/storages/session_projcache/sessions/$session_id.json"
done
usage="$(DSH_HOME="$usage_home" "$ROOT/bin/task-usage.sh" sess-test 2>/dev/null)"
if [[ "$usage" == "6000" ]]; then
  pass "task-usage складывает счётчики (6000)"
else
  fail "task-usage вернул: $usage"
fi

guard_repo="$WORK/guard"
make_repo "$guard_repo"
( cd "$guard_repo" && ./bin/task-new.sh "Закреплённая задача" --owner sess-owner >/dev/null 2>&1 )
# Незакреплённую карточку не берут ни с чужой ролью, ни без имени вовсе.
( cd "$guard_repo" && ./bin/task-new.sh "Свободная задача" >/dev/null 2>&1 )
if ( cd "$guard_repo/worktrees/002" && env -u DSH_SESSION_ID ./bin/task-move.sh 002 in-progress >"$WORK/out19" 2>&1 ); then
  fail "без --owner задачу брать нельзя"
else
  if grep -q "не знаю, кто берёт" "$WORK/out19"; then
    pass "без имени исполнителя задача не берётся"
  else
    fail "сообщение: $(cat "$WORK/out19")"
  fi
fi
if ( cd "$guard_repo/worktrees/002" && ./bin/task-move.sh 002 in-progress --owner sess-anyone >"$WORK/out20" 2>&1 ); then
  fail "незакреплённую задачу брать нельзя"
else
  if grep -q "не закреплена" "$WORK/out20"; then
    pass "незакреплённая задача не берётся"
  else
    fail "сообщение: $(cat "$WORK/out20")"
  fi
  if grep -q -- "--owner" "$WORK/out20"; then
    fail "подсказка отказа печатает готовую команду и учит обходу"
  else
    pass "подсказка отказа не печатает команду"
  fi
fi
if ( cd "$guard_repo/worktrees/002" && ./bin/task-move.sh 002 in-progress --owner sess-anyone --force >/dev/null 2>&1 ); then
  pass "--force берёт незакреплённую задачу"
else
  fail "--force не сработал"
fi
# Возврат из ревью: чужая роль возвращает карточку без --force и без смены владельца.
assign_repo="$WORK/return"
make_repo "$assign_repo"
( cd "$assign_repo" && ./bin/task-new.sh "Задача на возврат" --owner sess-worker >/dev/null 2>&1 )
( cd "$assign_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-worker --role worker >/dev/null 2>&1 )
( cd "$assign_repo/worktrees/001" && DSH_HOME="$usage_home" DSH_SESSION_ID=sess-worker \
    ./bin/task-move.sh 001 in-review --role worker --tokens auto >/dev/null 2>&1 )
return_card="$assign_repo/worktrees/001/.kanban/tasks/001.md"
if ( cd "$assign_repo/worktrees/001" && DSH_HOME="$usage_home" DSH_SESSION_ID=sess-reviewer \
     ./bin/task-move.sh 001 in-progress --role reviewer --tokens auto \
     --note "вернуть: пункт 1, пункт 2" >"$WORK/out22" 2>&1 ); then
  pass "ревьювер вернул карточку без --force"
else
  fail "возврат из ревью отклонён: $(cat "$WORK/out22")"
fi
if grep -q '^status: in-progress' "$return_card"; then pass "карточка вернулась в in-progress"; else fail "статус: $(grep '^status:' "$return_card")"; fi
if grep -q '^owner: sess-worker' "$return_card"; then pass "владелец остался исполнителем"; else fail "owner: $(grep '^owner:' "$return_card")"; fi
if grep -q '^role: worker' "$return_card"; then pass "роль снова worker"; else fail "role: $(grep '^role:' "$return_card")"; fi
if grep -q '^tokens_reviewer: ' "$return_card"; then pass "расход ревьювера записан"; else fail "нет tokens_reviewer"; fi

echo "== выдача задач: перезапись владельца, fallback и порядок проверок"
owner_repo="$WORK/owner"
make_repo "$owner_repo"
( cd "$owner_repo" && ./bin/task-new.sh "Закреплённая задача" --owner sess-owner >/dev/null 2>&1 )
if ( cd "$owner_repo/worktrees/001" && ./bin/task-move.sh 001 todo --owner sess-thief >"$WORK/out23" 2>&1 ); then
  fail "чужой владелец не должен переписываться"
else
  if grep -q "владелец меняется только" "$WORK/out23"; then
    pass "смена владельца чужой карточки отвергнута"
  else
    fail "сообщение: $(cat "$WORK/out23")"
  fi
fi
if ( cd "$owner_repo/worktrees/001" && ./bin/task-move.sh 001 todo --owner sess-owner >/dev/null 2>&1 ); then
  pass "владелец переписывает свой owner без --force"
else
  fail "владелец не смог переписать свой owner"
fi
if ( cd "$owner_repo/worktrees/001" && DSH_SESSION_ID=sess-owner ./bin/task-move.sh 001 in-progress >/dev/null 2>&1 ); then
  pass "взятие задачи по \$DSH_SESSION_ID без --owner"
else
  fail "fallback на \$DSH_SESSION_ID не сработал"
fi

quoted_repo="$WORK/quoted"
make_repo "$quoted_repo"
( cd "$quoted_repo" && ./bin/task-new.sh "Кавычка в owner" >/dev/null 2>&1 )
( cd "$quoted_repo/worktrees/001" && ./bin/task-move.sh 001 todo --owner 'a"b' >/dev/null 2>&1 )
if ( cd "$quoted_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner 'a"b' >/dev/null 2>&1 ); then
  pass "owner с кавычкой читается после снятия экранирования"
else
  fail "владелец с кавычкой не смог взять карточку"
fi

owner_repo="$WORK/ownerforms"
make_repo "$owner_repo"
mkdir -p "$owner_repo/.kanban/tasks"
printf -- "---\nid: \"001\"\ntitle: Одинарные кавычки\nstatus: todo\nowner: 'sess-A'\n---\n" > "$owner_repo/.kanban/tasks/001.md"
printf -- "---\nid: \"002\"\ntitle: Ведущий пробел\nstatus: todo\nowner: \"  sess-A\"\n---\n" > "$owner_repo/.kanban/tasks/002.md"
printf -- "---\nid: \"003\"\ntitle: В работе без владельца\nstatus: in-progress\nowner: \"\"\n---\n" > "$owner_repo/.kanban/tasks/003.md"
if ( cd "$owner_repo" && ./bin/task-move.sh 001 in-progress --owner sess-A >/dev/null 2>&1 ); then
  pass "owner в одинарных кавычках читается"
else
  fail "владелец в одинарных кавычках не смог взять карточку"
fi
if ( cd "$owner_repo" && ./bin/task-move.sh 002 in-progress --owner sess-A >/dev/null 2>&1 ); then
  pass "ведущий пробел в owner снимается"
else
  fail "владелец с ведущим пробелом не смог взять карточку"
fi
if ( cd "$owner_repo" && ./bin/task-move.sh 003 in-progress --owner sess-thief >"$WORK/out48" 2>&1 ); then
  fail "карточку в работе без владельца нельзя дописать себе"
else
  if grep -q "не закреплена" "$WORK/out48"; then
    pass "карточка в работе без владельца не дописывается чужаком"
  else
    fail "сообщение: $(cat "$WORK/out48")"
  fi
fi
if ( cd "$owner_repo" && ./bin/task-move.sh 003 in-progress --owner sess-owner --force >/dev/null 2>&1 ); then
  pass "--force берёт карточку в работе без владельца"
else
  fail "--force не сработал на карточке без владельца"
fi

reassign_repo="$WORK/reassign"
make_repo "$reassign_repo"
( cd "$reassign_repo" && ./bin/task-new.sh "Переназначение" --owner sess-A >/dev/null 2>&1 )
if ( cd "$reassign_repo/worktrees/001" && ./bin/task-move.sh 001 todo --owner sess-B >"$WORK/out25" 2>&1 ); then
  fail "переназначение без --force не должно проходить"
else
  if grep -q "владелец меняется только" "$WORK/out25"; then
    pass "переназначение без --force отвергнуто"
  else
    fail "сообщение: $(cat "$WORK/out25")"
  fi
fi
if ( cd "$reassign_repo/worktrees/001" && ./bin/task-move.sh 001 todo --owner sess-B --force >/dev/null 2>&1 ) &&
   grep -q '^owner: sess-B' "$reassign_repo/worktrees/001/.kanban/tasks/001.md"; then
  pass "--force переназначает задачу другой сессии"
else
  fail "переназначение через --force не сработало"
fi

blocked_repo="$WORK/blocked"
make_repo "$blocked_repo"
( cd "$blocked_repo" && ./bin/task-new.sh "Блокировка" --owner sess-owner >/dev/null 2>&1 )
( cd "$blocked_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-owner --role worker >/dev/null 2>&1 )
( cd "$blocked_repo/worktrees/001" && ./bin/task-move.sh 001 blocked --note "ждём человека" >/dev/null 2>&1 )
if ( cd "$blocked_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-thief >"$WORK/out26" 2>&1 ); then
  fail "чужак не должен снимать блокировку"
else
  if grep -q "закреплена за sess-owner" "$WORK/out26"; then
    pass "снятие чужой блокировки отвергнуто"
  else
    fail "сообщение: $(cat "$WORK/out26")"
  fi
fi
if ( cd "$blocked_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-owner >/dev/null 2>&1 ); then
  pass "владелец снимает блокировку"
else
  fail "владелец не смог снять блокировку"
fi

space_repo="$WORK/space"
make_repo "$space_repo"
mkdir -p "$space_repo/.kanban/tasks"
printf -- '---\nid: "001"\ntitle: Пробел в статусе\nstatus: "todo "\nowner: sess-owner\nupdated: ""\n---\n' > "$space_repo/.kanban/tasks/001.md"
if ( cd "$space_repo" && ./bin/task-move.sh 001 in-progress --owner sess-thief >/dev/null 2>&1 ); then
  fail "статус с хвостовым пробелом не должен обходить guard"
else
  pass "хвостовой пробел в статусе больше не обходит guard"
fi

merged_repo="$WORK/merged"
make_repo "$merged_repo"
mkdir -p "$merged_repo/.kanban/tasks"
printf -- '---\nid: "001"\ntitle: Слитая\nstatus: merged\nowner: ""\nupdated: ""\n---\n' > "$merged_repo/.kanban/tasks/001.md"
if ( cd "$merged_repo" && ./bin/task-move.sh 001 in-progress >"$WORK/out24" 2>&1 ); then
  fail "merged → in-progress не должен проходить"
else
  if grep -q "недопустимый переход: merged → in-progress" "$WORK/out24"; then
    pass "сначала проверяется переход, потом владелец"
  else
    fail "сообщение: $(cat "$WORK/out24")"
  fi
fi
if ( cd "$guard_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-other >"$WORK/out13" 2>&1 ); then
  fail "чужую закреплённую задачу брать нельзя"
else
  if grep -q "закреплена за sess-owner" "$WORK/out13"; then
    pass "перехват закреплённой задачи отвергнут"
  else
    fail "сообщение отказа: $(cat "$WORK/out13")"
  fi
fi
if ( cd "$guard_repo/worktrees/001" && DSH_HOME="$usage_home" DSH_SESSION_ID=sess-owner \
     ./bin/task-move.sh 001 in-progress --owner sess-owner --role worker --tokens auto >/dev/null 2>&1 ); then
  pass "владелец берёт свою задачу и пишет расход"
else
  fail "владелец не смог взять задачу"
fi
guard_card="$guard_repo/worktrees/001/.kanban/tasks/001.md"
if grep -q '^tokens_worker: 6000' "$guard_card"; then pass "расход роли записан"; else fail "tokens_worker: $(grep '^tokens' "$guard_card")"; fi
if grep -q '^tokens: 6000' "$guard_card"; then pass "суммарный расход посчитан"; else fail "tokens: $(grep '^tokens:' "$guard_card")"; fi
if grep -q '^since: ' "$guard_card"; then pass "метка since записана"; else fail "since не записан"; fi

echo "== таблица файлов в KANBAN.md не врёт"
# Смотрим только таблицу раздела «Что лежит в проекте»: в других таблицах
# встречаются команды и голые имена файлов, и проверка путей к ним не относится.
missing=""; checked=0
while IFS= read -r row; do
  first="$(printf '%s' "$row" | sed -e 's/^| //' -e 's/ |.*$//')"
  for path in $(printf '%s' "$first" | grep -o '`[^`]*`' | tr -d '`'); do
    case "$path" in *"{"*|*"*"*) continue ;; esac
    checked=$((checked + 1))
    [[ -e "$ROOT/$path" ]] || missing="$missing $path"
  done
done < <(awk '/^## Что лежит в проекте/{inside=1; next} inside && /^## /{exit} inside && /^\| `/{print}' "$ROOT/KANBAN.md")
if (( checked == 0 )); then
  fail "проверка таблицы файлов извлекла 0 путей: она ничего не проверяет"
elif [[ -z "$missing" ]]; then
  pass "все пути из таблицы файлов существуют (проверено $checked)"
else
  fail "в таблице файлов есть несуществующие пути:$missing"
fi

echo "== дамп доски"
# В публичном снапшоте у репозитория может не быть карточек (локальная история
# работы не публикуется), поэтому здесь проверяем только шапку дампа, а колонки
# и карточки — на самодостаточной фикстуре ниже.
if "$ROOT/bin/board-status.sh" >"$WORK/out58" 2>&1 && grep -q "^доска:" "$WORK/out58"; then
  pass "дамп доски печатает шапку"
else
  fail "дамп доски упал: $(head -3 "$WORK/out58" 2>/dev/null)"
fi
# Фикстура самодостаточна: карточка в main и одноимённая в работе — как в проекте.
dump_repo="$WORK/dumprepo"
mkdir -p "$dump_repo/.kanban/tasks" "$dump_repo/worktrees/001/.kanban/tasks"
printf -- "---\nid: \"001\"\nstatus: todo\ntitle: Карточка в ветке\n---\n" > "$dump_repo/.kanban/tasks/001.md"
printf -- "---\nid: \"001\"\nstatus: in-progress\ntitle: Карточка в ветке\nowner: sess-a\nrole: worker\n---\n" > "$dump_repo/worktrees/001/.kanban/tasks/001.md"
if "$ROOT/bin/board-status.sh" --root "$dump_repo" >"$WORK/out59" 2>&1 && grep -q "в ветке" "$WORK/out59" && grep -q "in-progress" "$WORK/out59"; then
  pass "карточка из worktree помечена «в ветке» и берётся её статус"
else
  fail "нет отметки ветки: $(head -3 "$WORK/out59")"
fi
if "$ROOT/bin/board-status.sh" --root "$dump_repo" >"$WORK/out59b" 2>&1 && grep -q "^  #001" "$WORK/out59b" && grep -q "in-progress" "$WORK/out59b"; then
  pass "дамп доски печатает колонки и карточки"
else
  fail "дамп фикстуры: $(head -3 "$WORK/out59b")"
fi
# Работа уже в main, а worktree забыли убрать: свежая запись побеждает, как на доске.
printf -- "---\nid: \"001\"\nstatus: merged\ntitle: Карточка в ветке\nupdated: 2026-10-15T10:00:00Z\n---\n" > "$dump_repo/.kanban/tasks/001.md"
printf -- "---\nid: \"001\"\nstatus: in-progress\ntitle: Карточка в ветке\nupdated: 2026-10-14T10:00:00Z\n---\n" > "$dump_repo/worktrees/001/.kanban/tasks/001.md"
if "$ROOT/bin/board-status.sh" --root "$dump_repo" >"$WORK/out62" 2>&1 && grep -q "\[merged\]" "$WORK/out62"; then
  pass "старая копия из ветки не перебивает свежую карточку main"
else
  fail "статус взят из ветки: $(grep '#001' "$WORK/out62" | head -1)"
fi
if "$ROOT/bin/board-status.sh" --help >"$WORK/out63" 2>&1 && grep -q "bin/board-status.sh --root" "$WORK/out63"; then
  pass "у дампа есть справка"
else
  fail "справка: $(head -1 "$WORK/out63")"
fi
# Доска терпима к записи статуса: пробелы и регистр приводятся, а неизвестный
# статус (wip) — ошибка unknown_status (#094), а не «молча in-progress».
printf -- "---\nid: \"003\"\nstatus: \"ready \"\ntitle: Пробельный статус\n---\n" > "$dump_repo/.kanban/tasks/003.md"
printf -- "---\nid: \"004\"\nstatus: wip\ntitle: Неизвестный статус\n---\n" > "$dump_repo/.kanban/tasks/004.md"
if "$ROOT/bin/board-status.sh" --root "$dump_repo" --json >"$WORK/out64" 2>&1; then
  columns="$("$ROOT/bin/node.sh" -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const m={};for(const c of d.cards)m[c.id]={s:c.status,u:c.unknownStatus||''};console.log([m['003'].s,m['004'].s,m['004'].u].join(','))" "$WORK/out64")"
  if [[ "$columns" == "ready,,wip" ]]; then
    pass "дамп приводит запись статуса и отдаёт неизвестный как unknown_status"
  else
    fail "колонки: $columns"
  fi
else
  fail "json упал: $(head -1 "$WORK/out64")"
fi
if "$ROOT/bin/board-status.sh" --root "$dump_repo" >"$WORK/out64b" 2>&1 &&
   grep -q "unknown_status" "$WORK/out64b" && grep -q "«wip»" "$WORK/out64b"; then
  pass "дамп печатает unknown_status с самим значением"
else
  fail "unknown в дампе: $(grep -i unknown "$WORK/out64b" || head -3 "$WORK/out64b")"
fi
code=0
"$ROOT/bin/board-status.sh" --root --json >"$WORK/out65" 2>&1 || code=$?
if [[ "$code" == "2" ]] && grep -q "начинается с «-»" "$WORK/out65"; then
  pass "дефисное значение --root отвергнуто с подсказкой"
else
  fail "код $code, вывод: $(head -1 "$WORK/out65")"
fi
if "$ROOT/bin/board-status.sh" --root "$dump_repo" --json >"$WORK/out60" 2>&1 &&
  "$ROOT/bin/node.sh" -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); if(!Array.isArray(d.cards)||!d.cards.length) process.exit(1)" "$WORK/out60"; then
  pass "--json отдаёт карточки машинно"
else
  fail "json фикстуры: $(head -2 "$WORK/out60")"
fi
if "$ROOT/bin/board-status.sh" --json >"$WORK/out60b" 2>&1 &&
  "$ROOT/bin/node.sh" -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); if(!Array.isArray(d.cards)||typeof d.root!=='string') process.exit(1)" "$WORK/out60b"; then
  pass "--json на репозитории даёт валидную структуру"
else
  fail "json репозитория: $(head -2 "$WORK/out60b")"
fi
code=0
"$ROOT/bin/board-status.sh" --root >"$WORK/out61" 2>&1 || code=$?
if [[ "$code" == "2" ]] && grep -q "требует значения" "$WORK/out61"; then
  pass "--root без значения: код 2 и подсказка"
else
  fail "код $code, вывод: $(head -1 "$WORK/out61")"
fi

echo "== дочерние доски: манифест дерева (bin/board-children.sh)"
children="$WORK/children"
children_script="$ROOT/bin/board-children.sh"
children_mkboard() { mkdir -p "$1/.kanban/tasks"; }
children_mkboard "$children/tree"
children_mkboard "$children/tree/a"
children_mkboard "$children/tree/a/b"
children_mkboard "$children/tree/a/b/c"
children_mkboard "$children/tree/other"
children_mkboard "$children/tree/worktrees/001"
children_mkboard "$children/tree/node_modules/pkg"
children_mkboard "$children/tree/.git/hooks"
children_mkboard "$children/tree/.idea/workspace"
# Артефактные клоны (ТЗ §5.6, #097): досками не считаются.
children_mkboard "$children/tree/target/out"
children_mkboard "$children/tree/build/out"
children_mkboard "$children/tree/templates/board"
children_mkboard "$children/tree/.build/review"
children_mkboard "$children/tree/.review-42"
children_mkboard "$children/tree/.dsh/store"
children_mkboard "$children/tree/.cache/boards"
children_mkboard "$children/outside"
# Физический путь: скрипт нормализует доски через pwd -P, а на macOS /var —
# симлинк на /private/var, и логический путь не совпал бы сам с собой.
children_outside="$(cd "$children/outside" && pwd -P)"

# Пути и заголовки из манифеста: по строке на доску.
children_paths() {
  python3 -c '
import json, sys
data = json.load(open(sys.argv[1]))
print("\n".join(board["path"] for board in data["boards"]))
' "$1"
}
children_titles() {
  python3 -c '
import json, sys
data = json.load(open(sys.argv[1]))
print("\n".join(board["title"] for board in data["boards"]))
' "$1"
}

children_default="$children/default.json"
children_code=0
"$children_script" --root "$children/tree" --print >"$children_default" 2>"$WORK/children0" || children_code=$?
children_expected="$(printf '%s\n' . a a/b a/b/c other)"
if [[ "$children_code" == "0" ]] && [[ "$(children_paths "$children_default" 2>/dev/null)" == "$children_expected" ]]; then
  pass "обход находит все доски дерева и только их (глубина 4)"
else
  fail "обход: код $children_code, пути: $(children_paths "$children_default" 2>&1 | tr '\n' ' ')"
fi
if python3 -c "
import json, sys
data = json.load(open('$children_default'))
sys.exit(0 if data.get('version') == 1 and [b['title'] for b in data['boards']] == ['tree', 'a', 'b', 'c', 'other'] else 1)
"; then
  pass "version 1 и title — последний сегмент пути (у корня — имя каталога)"
else
  fail "заголовки: $(children_titles "$children_default" 2>&1 | tr '\n' ' ')"
fi
if children_paths "$children_default" | grep -qE '(^|/)(worktrees|node_modules|\.git|\.idea|target|build|templates|\.build|\.review-42|\.dsh|\.cache)(/|$)'; then
  fail "в манифест попали служебные каталоги"
else
  pass "worktrees, node_modules, target/build/templates, .build/.review-*/.dsh/.cache и скрытые каталоги пропущены"
fi

# Список конфигурируемый: ignore из .kanban/board.json корня обхода.
printf '{"ignore": ["other"]}\n' > "$children/tree/.kanban/board.json"
children_ignored="$children/ignored.json"
if "$children_script" --root "$children/tree" --print >"$children_ignored" 2>/dev/null &&
   ! children_paths "$children_ignored" | grep -qx "other" &&
   children_paths "$children_ignored" | grep -qx "a"; then
  pass "ignore из board.json исключает каталог (other), остальные доски на месте"
else
  fail "ignore из board.json: $(children_paths "$children_ignored" 2>&1 | tr '\n' ' ')"
fi
rm -f "$children/tree/.kanban/board.json"
if [[ -e "$children/tree/.kanban/children.json" ]]; then
  fail "--print не должен писать файл в --root"
else
  pass "--print не создаёт файл манифеста"
fi

children_code=0
"$children_script" --root "$children/tree" --depth 1 --print >"$WORK/children1" 2>/dev/null || children_code=$?
if [[ "$children_code" == "0" ]] && [[ "$(children_paths "$WORK/children1")" == "$(printf '%s\n' . a other)" ]]; then
  pass "--depth 1 ограничивает вложенность (корень и первый уровень)"
else
  fail "--depth 1: $(children_paths "$WORK/children1" 2>&1 | tr '\n' ' ')"
fi
"$children_script" --root "$children/tree" --depth 0 --print >"$WORK/children2" 2>/dev/null
if [[ "$(children_paths "$WORK/children2")" == "." ]]; then
  pass "--depth 0 оставляет только корневую доску"
else
  fail "--depth 0: $(children_paths "$WORK/children2" 2>&1 | tr '\n' ' ')"
fi

children_out="$children/custom/manifest.json"
if ( cd "$children" && "$children_script" --root tree --out "$children_out" >"$WORK/children3" 2>&1 ) &&
   [[ -f "$children_out" ]] &&
   cmp -s "$children_out" "$children_default"; then
  pass "--out пишет в указанный путь тот же манифест, что --print"
else
  fail "--out: $(cat "$WORK/children3" 2>/dev/null | head -2)"
fi
"$children_script" --root "$children/tree" --out "$children_out" >/dev/null 2>&1
children_sum1="$(cksum "$children_out")"
"$children_script" --root "$children/tree" --out "$children_out" >/dev/null 2>&1
if [[ "$children_sum1" == "$(cksum "$children_out")" ]]; then
  pass "повторный запуск идемпотентен (тот же файл)"
else
  fail "идемпотентность: $children_sum1 vs $(cksum "$children_out")"
fi

"$children_script" --root "$children/tree" --base "$children" --print >"$WORK/children4" 2>/dev/null
if [[ "$(children_paths "$WORK/children4")" == "$(printf '%s\n' tree tree/a tree/a/b tree/a/b/c tree/other)" ]]; then
  pass "--base задаёт относительные пути (включая имя корня дерева)"
else
  fail "--base: $(children_paths "$WORK/children4" 2>&1 | tr '\n' ' ')"
fi

"$children_script" --root "$children/tree" --board "$children_outside" --print >"$WORK/children5" 2>/dev/null
if children_paths "$WORK/children5" | grep -qx "$children_outside"; then
  pass "внешняя доска (--board вне --base) пишется абсолютным путём"
else
  fail "внешняя доска: $(children_paths "$WORK/children5" 2>&1 | tr '\n' ' ')"
fi

"$children_script" --root "$children/tree" --board other --print >"$WORK/children6" 2>/dev/null
children_dedup="$(children_paths "$WORK/children6")"
if [[ "$(printf '%s\n' "$children_dedup" | grep -cx other)" == "1" ]] &&
   [[ "$(printf '%s\n' "$children_dedup" | grep -c .)" == "5" ]]; then
  pass "--board относительным путём разрешается от --root и не дублирует доску"
else
  fail "--board other: $(printf '%s\n' "$children_dedup" | tr '\n' ' ')"
fi

children_code=0
"$children_script" --root "$children/nope" >/dev/null 2>"$WORK/children7" || children_code=$?
if [[ "$children_code" == "2" ]] && grep -q "нет каталога --root" "$WORK/children7"; then
  pass "несуществующий --root — код 2 и объяснение"
else
  fail "нет --root: код $children_code, $(head -1 "$WORK/children7")"
fi
children_code=0
"$children_script" --root "$children/tree" --depth abc >/dev/null 2>"$WORK/children8" || children_code=$?
if [[ "$children_code" == "2" ]] && grep -q -- "--depth" "$WORK/children8"; then
  pass "мусор в --depth — код 2 и объяснение"
else
  fail "--depth abc: код $children_code, $(head -1 "$WORK/children8")"
fi
children_code=0
"$children_script" --root "$children/tree" --depth 10 >/dev/null 2>"$WORK/children9" || children_code=$?
if [[ "$children_code" == "2" ]]; then
  pass "--depth вне диапазона 0…9 — код 2"
else
  fail "--depth 10: код $children_code"
fi
: > "$children/not-a-dir"
children_code=0
"$children_script" --root "$children/tree" --out "$children/not-a-dir/children.json" >/dev/null 2>"$WORK/children10" || children_code=$?
if [[ "$children_code" == "1" ]] && grep -q "не удалось" "$WORK/children10"; then
  pass "некуда писать — код 1 и объяснение"
else
  fail "запись: код $children_code, $(head -1 "$WORK/children10")"
fi

echo "== session-preset: офлайн-смена пресета сессии (DSH закрыт)"
sp="$WORK/session-preset"
sp_home="$sp/dsh"
sp_board="$sp/board"
mkdir -p "$sp_board/.kanban"
cat > "$sp/mk-log.mjs" <<'MKLOG'
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
const [home, id, cwd, preset, openTurn] = process.argv.slice(2);
const frame = (value) =>
  zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`, "utf8"), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
const events = [{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } }];
let seq = 1;
if (preset !== "standard") {
  events.push({ type: "agent-preset/selected", seq, time: 2, data: { agentPreset: preset } });
  seq += 1;
}
events.push({ type: "turn/end", seq, time: 3, data: { turn: 1, reason: "done" } });
seq += 1;
if (openTurn === "open") events.push({ type: "turn/start", seq, time: 4, data: { turn: 2 } });
const dir = path.join(home, "sessions", `--${cwd.replaceAll("/", "-")}--`, id);
fs.mkdirSync(dir, { recursive: true });
const header = { type: "session", version: 4, id, createdAt: 1, cwd, agentPreset: "standard" };
fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), Buffer.concat([frame(header), ...events.map(frame)]));
fs.writeFileSync(path.join(dir, "session.lock"), "");
console.log(dir);
MKLOG
sp_log="$("$ROOT/bin/node.sh" "$sp/mk-log.mjs" "$sp_home" "session-beef0001" "$sp_board" "standard" "closed")"
sp_session="$sp_log/session.v4.jsonl.zstd"
sp() { DSH_HOME="$sp_home" "$ROOT/bin/session-preset.sh" "$@"; }

sp_code=0
sp --help >"$WORK/sp0" 2>&1 || sp_code=$?
if [[ "$sp_code" == "0" ]] && grep -q -- "--to <preset>" "$WORK/sp0"; then
  pass "session-preset --help: код 0 и справка"
else
  fail "session-preset --help: код $sp_code, $(head -1 "$WORK/sp0")"
fi
sp_code=0
sp >"$WORK/sp1" 2>&1 || sp_code=$?
if [[ "$sp_code" == "2" ]] && grep -q "не указана цель" "$WORK/sp1"; then
  pass "session-preset без цели: код 2 и подсказка"
else
  fail "session-preset без цели: код $sp_code, $(head -1 "$WORK/sp1")"
fi
sp_code=0
sp --session beef0001 --to worker --frobnicate >"$WORK/sp2" 2>&1 || sp_code=$?
if [[ "$sp_code" == "2" ]] && grep -q "неизвестный аргумент" "$WORK/sp2"; then
  pass "session-preset с неизвестным флагом: код 2"
else
  fail "session-preset неизвестный флаг: код $sp_code, $(head -1 "$WORK/sp2")"
fi

sp_code=0
sp --list >"$WORK/sp3" 2>&1 || sp_code=$?
if [[ "$sp_code" == "0" ]] && grep -q "session-beef0001" "$WORK/sp3" && grep -q "пресет: standard" "$WORK/sp3"; then
  pass "session-preset --list показывает сессию, cwd и пресет"
else
  fail "session-preset --list: код $sp_code, $(head -3 "$WORK/sp3" | tr '\n' ' ')"
fi

sp_before="$(cksum "$sp_session")"
sp_code=0
sp --session beef0001 --to worker --dry-run --yes >"$WORK/sp4" 2>&1 || sp_code=$?
if [[ "$sp_code" == "0" ]] && [[ "$(cksum "$sp_session")" == "$sp_before" ]] && grep -q "dry-run" "$WORK/sp4"; then
  pass "session-preset --dry-run: план без изменений файла"
else
  fail "session-preset --dry-run: код $sp_code, $(head -2 "$WORK/sp4" | tr '\n' ' ')"
fi

sp_code=0
sp --session beef0001 --to ghost --yes >"$WORK/sp5" 2>&1 || sp_code=$?
if [[ "$sp_code" == "1" ]] && grep -q "неизвестен" "$WORK/sp5"; then
  pass "session-preset: неизвестный пресет — код 1"
else
  fail "session-preset неизвестный пресет: код $sp_code, $(head -1 "$WORK/sp5")"
fi

sp_code=0
sp --session beef0001 --to worker --yes >"$WORK/sp6" 2>&1 || sp_code=$?
if [[ "$sp_code" == "0" ]] && grep -q "перезапустите DSH" "$WORK/sp6"; then
  pass "session-preset меняет пресет и напоминает про перезапуск"
else
  fail "session-preset смена: код $sp_code, $(head -2 "$WORK/sp6" | tr '\n' ' ')"
fi
if sp --list >"$WORK/sp7" 2>&1 && grep -q "standard→worker" "$WORK/sp7"; then
  pass "session-preset: проекция пресета после смены — worker"
else
  fail "session-preset: проекция после смены: $(grep -A2 beef0001 "$WORK/sp7" | tr '\n' ' ')"
fi
if ls "$sp_home/session-backups" 2>/dev/null | grep -q "session-beef0001\..*\.zst"; then
  pass "session-preset: бэкап лога создан"
else
  fail "session-preset: бэкап не создан"
fi
if grep -q '"worker"' "$sp_board/.kanban/.watcher-roles.json" 2>/dev/null; then
  pass "session-preset: карта ролей доски обновлена"
else
  fail "session-preset: карта ролей не обновлена: $(cat "$sp_board/.kanban/.watcher-roles.json" 2>/dev/null)"
fi

# DSH «запущен»: держим тот же flock, что и DSH, на session.lock (python3).
python3 - "$sp_log/session.lock" <<'SPLOCK' >"$WORK/sp8" 2>&1 &
import fcntl, sys, time
handle = open(sys.argv[1], "r+")
fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
print("ok", flush=True)
time.sleep(8)
SPLOCK
sp_holder=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  grep -q ok "$WORK/sp8" 2>/dev/null && break
  sleep 0.2
done
sp_code=0
sp --session beef0001 --to reviewer --yes >"$WORK/sp9" 2>&1 || sp_code=$?
kill "$sp_holder" 2>/dev/null
wait "$sp_holder" 2>/dev/null
if [[ "$sp_code" == "1" ]] && grep -q "DSH держит сессию" "$WORK/sp9"; then
  pass "session-preset: живой DSH (flock) — отказ, код 1"
else
  fail "session-preset при живом DSH: код $sp_code, $(head -2 "$WORK/sp9" | tr '\n' ' ')"
fi

sp_backup="$(ls "$sp_home/session-backups"/session-beef0001.*.zst | grep -v pre-restore | head -1)"
sp_code=0
sp --restore "$sp_backup" >"$WORK/sp10" 2>&1 || sp_code=$?
if [[ "$sp_code" == "0" ]] && sp --list 2>/dev/null | grep -q "пресет: standard  seq: 1"; then
  pass "session-preset --restore возвращает лог из бэкапа"
else
  fail "session-preset --restore: код $sp_code, $(head -2 "$WORK/sp10" | tr '\n' ' ')"
fi
sp_code=0
sp --restore "$sp/no-such.zst" >"$WORK/sp11" 2>&1 || sp_code=$?
if [[ "$sp_code" == "1" ]] && grep -q "не найден" "$WORK/sp11"; then
  pass "session-preset --restore несуществующего файла: код 1"
else
  fail "session-preset --restore нет файла: код $sp_code, $(head -1 "$WORK/sp11")"
fi

# Открытый ход без --force — отказ (файл не меняется), с --force — проходит.
"$ROOT/bin/node.sh" "$sp/mk-log.mjs" "$sp_home" "session-cafe0002" "$sp_board" "standard" "open" >/dev/null
sp_open="$sp_home/sessions/--$(printf '%s' "$sp_board" | tr '/' '-')--/session-cafe0002/session.v4.jsonl.zstd"
sp_before="$(cksum "$sp_open")"
sp_code=0
sp --session cafe0002 --to worker --yes >"$WORK/sp12" 2>&1 || sp_code=$?
if [[ "$sp_code" == "1" ]] && grep -q "открытый ход" "$WORK/sp12" && [[ "$(cksum "$sp_open")" == "$sp_before" ]]; then
  pass "session-preset: открытый ход без --force — отказ, файл цел"
else
  fail "session-preset открытый ход: код $sp_code, $(head -2 "$WORK/sp12" | tr '\n' ' ')"
fi
sp_code=0
sp --session cafe0002 --to worker --force --no-roles --yes >"$WORK/sp13" 2>&1 || sp_code=$?
if [[ "$sp_code" == "0" ]]; then
  pass "session-preset: --force разрешает смену при открытом ходе"
else
  fail "session-preset --force: код $sp_code, $(head -2 "$WORK/sp13" | tr '\n' ' ')"
fi

# --cwd и --from: фильтр по каталогу сессии.
sp_code=0
sp --cwd "$sp_board" --from worker --to reviewer --force --dry-run --yes >"$WORK/sp14" 2>&1 || sp_code=$?
if [[ "$sp_code" == "0" ]] && grep -q "session-cafe0002" "$WORK/sp14"; then
  pass "session-preset --cwd/--from фильтруют сессии по каталогу и пресету"
else
  fail "session-preset --cwd/--from: код $sp_code, $(head -3 "$WORK/sp14" | tr '\n' ' ')"
fi

echo "== таблица файлов не отстаёт от набора"
# Проверяем те же строки таблицы, что и выше: файл набора, которого в ней нет, —
# такая же ошибка, как путь, которого нет на диске (#033). Внутренние проверки
# набора в таблицу не входят: их видно из bin/test.sh.
table="$(awk '/^## Что лежит в проекте/{inside=1; next} inside && /^## /{exit} inside{print}' "$ROOT/KANBAN.md")"
unlisted=""
for path in $(cd "$ROOT" && ls bin/* dsh-kanban/lib/*.js dsh-kanban/test/*.mjs dsh-kanban/docs/*.mjs dsh-kanban/docs/*.py 2>/dev/null); do
  case "$path" in
    bin/test-scripts.sh) continue ;;
  esac
  printf '%s' "$table" | grep -q "\`$path\`" || unlisted="$unlisted $path"
done
if [[ -z "$unlisted" ]]; then
  pass "каждый файл набора упомянут в таблице"
else
  fail "в таблице не упомянуты:$unlisted"
fi

echo "== пресеты ролей: генерация строк и установка в патч-слой профиля"
preset_home="$WORK/preset-home"
mkdir -p "$preset_home/profiles/demo"
printf '[]\n' > "$preset_home/profiles/demo/cordis.patch.yml"
if "$ROOT/bin/gen-role-presets.sh" --standard "$ROOT/test/fixtures/standard.patch.yml" \
     --personas "$ROOT/agent-presets" --out "$WORK/role-presets.patch.yml" >"$WORK/out20" 2>&1; then
  rows=$(grep -c 'id: preset-' "$WORK/role-presets.patch.yml")
  if [[ "$rows" == "6" ]]; then pass "сгенерированы строки шести ролей"; else fail "строк пресетов: $rows"; fi
  if grep -q "Ты исполнитель" "$WORK/role-presets.patch.yml"; then
    pass "персона роли попала в строку"
  else
    fail "в строке нет персоны роли"
  fi
  if grep -q "Тесты — обязательная часть работы" "$WORK/role-presets.patch.yml"; then
    pass "у исполнителя требование писать тесты"
  else
    fail "в пересоне исполнителя нет требования тестов"
  fi
  if grep -q "Запусти тесты задачи" "$WORK/role-presets.patch.yml"; then
    pass "ревьювер обязан запускать тесты"
  else
    fail "в пересоне ревьювера нет прогона тестов"
  fi
  if grep -q "Ты бизнес-аналитик" "$WORK/role-presets.patch.yml"; then
    pass "персона бизнес-аналитика попала в строку"
  else
    fail "нет персоны бизнес-аналитика"
  fi
  if grep -q "write-tests" "$WORK/role-presets.patch.yml"; then
    pass "исполнитель ссылается на скил write-tests"
  else
    fail "исполнитель не ссылается на write-tests"
  fi
  if grep -q "review-compat" "$WORK/role-presets.patch.yml"; then
    pass "ревьювер ссылается на скил review-compat"
  else
    fail "ревьювер не ссылается на review-compat"
  fi
  if grep -q "Ты \*\*менеджер\*\*" "$WORK/role-presets.patch.yml"; then
    pass "персона manager попала в строку"
  else
    fail "нет персоны manager"
  fi
  if grep -q '!!js' "$WORK/role-presets.patch.yml"; then
    pass "js-условия шаблона сохранены"
  else
    fail "потеряны !!js-условия"
  fi
  if grep -q 'tool-subagent-list-agents' "$WORK/role-presets.patch.yml"; then
    fail "list-agents не удалён пост-обработкой"
  else
    pass "list-agents удалён пост-обработкой"
  fi
  if [[ "$(grep -c 'id: memory-group' "$WORK/role-presets.patch.yml")" == "6" ]]; then
    pass "memory-group добавлен во все роли"
  else
    fail "memory-group: $(grep -c 'id: memory-group' "$WORK/role-presets.patch.yml")"
  fi
  if [[ "$(grep -c 'mode: timed' "$WORK/role-presets.patch.yml")" == "3" ]]; then
    pass "ask-user timed только у manager/dispatcher/analyst"
  else
    fail "ask-user timed: $(grep -c 'mode: timed' "$WORK/role-presets.patch.yml")"
  fi
  if "$ROOT/bin/gen-role-presets.sh" --standard "$ROOT/test/fixtures/standard.patch.yml" \
       --personas "$ROOT/agent-presets" --out "$WORK/role-presets-2.patch.yml" \
       --json "$WORK/role-presets-2.json" >/dev/null 2>&1; then
    sum1="$(cksum "$WORK/role-presets.patch.yml" | awk '{print $1 ":" $2}')"
    sum2="$(cksum "$WORK/role-presets-2.patch.yml" | awk '{print $1 ":" $2}')"
    if [[ "$sum1" == "$sum2" ]]; then
      pass "повторная генерация идемпотентна"
    else
      fail "генератор неидемпотентен: $sum1 vs $sum2"
    fi
  else
    fail "повторная генерация упала"
  fi
else
  fail "генерация пресетов упала: $(cat "$WORK/out20")"
fi
if "$ROOT/bin/gen-role-presets.sh" --standard "$ROOT/test/fixtures/standard-two-inserts.patch.yml" \
     --out "$WORK/bad-inserts.yml" >"$WORK/out44" 2>&1; then
  fail "шаблон с двумя блоками '- insert:' должен быть отвергнут"
else
  if grep -q "insert" "$WORK/out44"; then
    pass "шаблон с двумя блоками '- insert:' отвергнут"
  else
    fail "сообщение: $(cat "$WORK/out44")"
  fi
fi
if "$ROOT/bin/gen-role-presets.sh" --standard "$ROOT/test/fixtures/standard-two-prefixes.patch.yml" \
     --out "$WORK/bad-prefixes.yml" >"$WORK/out45" 2>&1; then
  fail "шаблон с двумя персонами должен быть отвергнут"
else
  if grep -q "prefix" "$WORK/out45"; then
    pass "шаблон с двумя персонами отвергнут"
  else
    fail "сообщение: $(cat "$WORK/out45")"
  fi
fi
if "$ROOT/bin/gen-role-presets.sh" --out "$WORK/role-presets-check.yml" >"$WORK/out46" 2>&1; then
  if cmp -s "$WORK/role-presets-check.yml" "$ROOT/presets/role-presets.patch.yml"; then
    pass "артефакт воспроизводится из встроенного шаблона"
  else
    fail "артефакт разошёлся со встроенным шаблоном: перегенерируйте bin/gen-role-presets.sh"
  fi
elif grep -q "не нашёл встроенный" "$WORK/out46"; then
  pass "встроенный шаблон недоступен — воспроизводимость не проверялась"
else
  fail "генератор упал: $(cat "$WORK/out46")"
fi
if "$ROOT/bin/install-presets.sh" --rows "$WORK/role-presets.patch.yml" \
     --profiles-dir "$preset_home/profiles" --profile demo >"$WORK/out21" 2>&1; then
  if grep -q "preset-worker" "$preset_home/profiles/demo/cordis.patch.yml"; then
    pass "строки установлены в патч-слой профиля"
  else
    fail "в патч-слое нет preset-worker"
  fi
else
  fail "установка пресетов упала: $(cat "$WORK/out21")"
fi
"$ROOT/bin/install-presets.sh" --rows "$WORK/role-presets.patch.yml" \
  --profiles-dir "$preset_home/profiles" --profile demo >/dev/null 2>&1
blocks=$(grep -c "пресеты ролей (bin/install-presets.sh)" "$preset_home/profiles/demo/cordis.patch.yml")
if [[ "$blocks" == "1" ]]; then pass "повторная установка идемпотентна"; else fail "блоков пресетов: $blocks"; fi
if "$ROOT/bin/install-presets.sh" --rows "$WORK/role-presets.patch.yml" \
     --profiles-dir "$preset_home/profiles" --profile ghost >/dev/null 2>&1; then
  fail "установка в несуществующий профиль должна падать"
else
  pass "несуществующий профиль даёт понятный отказ"
fi
# Недоступный патч-слой: понятное сообщение вместо трейсбека Python.
mkdir -p "$preset_home/profiles/readonly"
printf '[]\n' > "$preset_home/profiles/readonly/cordis.patch.yml"
chmod 444 "$preset_home/profiles/readonly/cordis.patch.yml"
if "$ROOT/bin/install-presets.sh" --rows "$WORK/role-presets.patch.yml" \
     --profiles-dir "$preset_home/profiles" --profile readonly >"$WORK/out47" 2>&1; then
  fail "запись в недоступный патч-слой не должна проходить"
else
  if grep -q "Traceback" "$WORK/out47"; then
    fail "установщик напечатал трейсбек вместо сообщения"
  else
    if grep -q "не удалось записать" "$WORK/out47"; then
      pass "недоступный патч-слой даёт понятное сообщение"
    else
      fail "сообщение: $(cat "$WORK/out47")"
    fi
  fi
fi
chmod 644 "$preset_home/profiles/readonly/cordis.patch.yml"

echo "== пресеты ролей: --takeover убирает legacy-блок из профиля"

# Миграция (#063): с версии, где определения регистрирует сам плагин, строки в
# профиле не нужны и дают в логе предупреждения о дубликатах. Takeover снимает
# блок между маркерами и не должен трогать остальной патч.
takeover_home="$WORK/takeover-home"
takeover_patch="$takeover_home/profiles/demo/cordis.patch.yml"
mkdir -p "$takeover_home/profiles/demo"
printf '# мой патч профиля\n- id: ui-settings\n  config:\n    enabled: true\n' > "$takeover_patch"
cp "$takeover_patch" "$WORK/takeover-before.yml"
"$ROOT/bin/install-presets.sh" --rows "$WORK/role-presets.patch.yml" \
  --profiles-dir "$takeover_home/profiles" --profile demo >/dev/null 2>&1
if grep -q "id: preset-worker" "$takeover_patch"; then
  pass "подготовка: блок пресетов установлен"
else
  fail "подготовка takeover: блок пресетов не установился"
fi
if "$ROOT/bin/install-presets.sh" --takeover \
     --profiles-dir "$takeover_home/profiles" --profile demo >"$WORK/out70" 2>&1; then
  if cmp -s "$takeover_patch" "$WORK/takeover-before.yml"; then
    pass "takeover удалил блок и сохранил остальной патч байт в байт"
  else
    fail "takeover испортил остальной патч: $(diff "$WORK/takeover-before.yml" "$takeover_patch" | head -5 | tr '\n' ' ')"
  fi
  if grep -q "удалён блок пресетов ролей" "$WORK/out70"; then
    pass "takeover говорит, что именно сделал"
  else
    fail "сообщение takeover: $(cat "$WORK/out70")"
  fi
else
  fail "takeover упал: $(cat "$WORK/out70")"
fi
code=0
"$ROOT/bin/install-presets.sh" --takeover \
  --profiles-dir "$takeover_home/profiles" --profile demo >"$WORK/out71" 2>&1 || code=$?
if [[ "$code" == "0" ]] && grep -q "нечего убирать" "$WORK/out71"; then
  pass "повторный takeover идемпотентен и говорит «нечего убирать» (код 0)"
else
  fail "повторный takeover: код $code, $(cat "$WORK/out71")"
fi
if grep -q "id: preset-" "$takeover_patch"; then
  fail "после повторного takeover в патче остались строки пресетов"
else
  pass "после takeover в патче нет строк пресетов"
fi
# Профиль, где патч состоял только из блока: после takeover должен остаться
# валидный пустой список, а не пустой документ.
only_home="$WORK/takeover-only"
mkdir -p "$only_home/profiles/demo"
: > "$only_home/profiles/demo/cordis.patch.yml"
"$ROOT/bin/install-presets.sh" --rows "$WORK/role-presets.patch.yml" \
  --profiles-dir "$only_home/profiles" --profile demo >/dev/null 2>&1
"$ROOT/bin/install-presets.sh" --takeover \
  --profiles-dir "$only_home/profiles" --profile demo >/dev/null 2>&1
if [[ "$(cat "$only_home/profiles/demo/cordis.patch.yml")" == "[]" ]]; then
  pass "profile из одного блока → после takeover остаётся валидный «[]»"
else
  fail "после takeover пустого патча: $(cat "$only_home/profiles/demo/cordis.patch.yml" | tr '\n' ' ')"
fi
# --dry-run ничего не меняет.
"$ROOT/bin/install-presets.sh" --rows "$WORK/role-presets.patch.yml" \
  --profiles-dir "$takeover_home/profiles" --profile demo >/dev/null 2>&1
cp "$takeover_patch" "$WORK/takeover-dry.yml"
if "$ROOT/bin/install-presets.sh" --takeover --dry-run \
     --profiles-dir "$takeover_home/profiles" --profile demo >"$WORK/out72" 2>&1 &&
   cmp -s "$takeover_patch" "$WORK/takeover-dry.yml" &&
   grep -q "удалил бы" "$WORK/out72"; then
  pass "--takeover --dry-run показывает план и не трогает патч"
else
  fail "--takeover --dry-run: $(cat "$WORK/out72")"
fi
if "$ROOT/bin/install-presets.sh" --takeover \
     --profiles-dir "$takeover_home/profiles" --profile ghost >"$WORK/out73" 2>&1; then
  fail "takeover в несуществующем профиле должен отказывать"
else
  pass "takeover в несуществующем профиле даёт понятный отказ"
fi

echo "== node без PATH: резолвер bin/node.sh"
if node_path="$(PATH=/usr/bin:/bin "$ROOT/bin/node.sh" --which 2>/dev/null)" && [[ -x "$node_path" ]]; then
  pass "node найден вне PATH: $node_path"
else
  fail "node.sh не нашёл Node при урезанном PATH"
fi
node_output="$(PATH=/usr/bin:/bin "$ROOT/bin/node.sh" -e 'process.stdout.write("ok")' 2>/dev/null || true)"
if [[ "$node_output" == "ok" ]]; then
  pass "node.sh выполняет код"
else
  fail "node.sh не выполнил код: $node_output"
fi
app_node="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node"
if [[ -x "$app_node" ]]; then
  chosen="$(DSH_NODE="$app_node" PATH=/usr/bin:/bin "$ROOT/bin/node.sh" --which 2>/dev/null)"
  if [[ "$chosen" == "$app_node" ]]; then
    pass "DSH_NODE имеет приоритет"
  else
    fail "DSH_NODE проигнорирован: $chosen"
  fi
fi
if DSH_NODE=/nonexistent "$ROOT/bin/node.sh" --which >"$WORK/out-node" 2>&1; then
  fail "несуществующий DSH_NODE должен приводить к отказу"
else
  if grep -q "DSH_NODE" "$WORK/out-node"; then
    pass "несуществующий DSH_NODE даёт понятный отказ"
  else
    fail "сообщение: $(cat "$WORK/out-node")"
  fi
fi

echo "== install-kanban: штатная установка и защита от двойного ряда"
kanban_home="$WORK/kanban-home"
mkdir -p "$kanban_home/profiles/demo"
printf '%s\n' '{"name":"dsh-profile-demo","private":true,"dependencies":{},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base"]}}}' \
  > "$kanban_home/profiles/demo/package.json"
cat > "$kanban_home/profiles/demo/cordis.patch.yml" <<'YAML'
# Канбан-доска агентских задач (пакет dsh-kanban).
- insert:
    - id: ui-kanban
      name: 'dsh-kanban'
YAML
if DSH_HOME="$kanban_home" PATH="/usr/bin:/bin" "$ROOT/bin/install-kanban.sh" demo >"$WORK/out16" 2>&1; then
  fail "install-kanban не должен ставить бандл поверх ручного ряда"
else
  if grep -q "вставлен вручную" "$WORK/out16"; then
    pass "двойной ряд отвергнут с объяснением"
  else
    fail "сообщение: $(cat "$WORK/out16")"
  fi
fi
if DSH_HOME="$kanban_home" PATH="/usr/bin:/bin" "$ROOT/bin/install-kanban.sh" demo --takeover >"$WORK/out17" 2>&1; then
  manifest="$kanban_home/profiles/demo/package.json"
  if python3 - "$manifest" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
deps = data.get("dependencies") or {}
bundles = ((data.get("dsh") or {}).get("profile") or {}).get("bundles") or []
ok = str(deps.get("dsh-kanban", "")).startswith("link:") and "dsh-kanban" in bundles
sys.exit(0 if ok else 1)
PY
  then
    pass "зависимость link: и бандл записаны в манифест профиля"
  else
    fail "манифест: $(cat "$manifest")"
  fi
  if [[ -L "$kanban_home/profiles/demo/node_modules/dsh-kanban" ]]; then
    pass "симлинк на пакет создан"
  else
    fail "нет симлинка node_modules/dsh-kanban"
  fi
  if grep -q "ui-kanban" "$kanban_home/profiles/demo/cordis.patch.yml"; then
    fail "ручной ряд остался в cordis.patch.yml"
  else
    pass "ручной ряд убран из cordis.patch.yml"
  fi
else
  fail "install-kanban --takeover упал: $(cat "$WORK/out17")"
fi
if DSH_HOME="$kanban_home" PATH="/usr/bin:/bin" "$ROOT/bin/install-kanban.sh" demo >"$WORK/out18" 2>&1 &&
   grep -q "уже объявлен" "$WORK/out18"; then
  pass "повторная установка идемпотентна"
else
  fail "повторный запуск: $(cat "$WORK/out18")"
fi

echo "== закрытый словарь статусов (#094, ТЗ §5.2)"
dict_repo="$WORK/dict"
make_repo "$dict_repo"
( cd "$dict_repo" && ./bin/task-new.sh "Словарь" --owner sess-dict >/dev/null 2>&1 )
dict_card="$dict_repo/worktrees/001/.kanban/tasks/001.md"
( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-dict --role worker >/dev/null 2>&1 )

# Неизвестный статус в аргументе — ошибка с кодом и подсказкой, а не молчание.
dict_code=0
( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 wip >"$WORK/dict1" 2>&1 ) || dict_code=$?
if [[ "$dict_code" == "2" ]] && grep -q "unknown_status" "$WORK/dict1" && grep -q "dropped" "$WORK/dict1"; then
  pass "task-move: неизвестный статус — unknown_status с подсказкой по словарю"
else
  fail "неизвестный статус: код $dict_code, $(cat "$WORK/dict1")"
fi
if [[ "$(grep -m1 '^status:' "$dict_card")" == "status: in-progress" ]]; then
  pass "task-move: отвергнутый переход не тронул карточку"
else
  fail "карточка изменилась: $(grep -m1 '^status:' "$dict_card")"
fi

# Легаси-синоним review: принимается как in-review молча.
if ( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 review --role worker >"$WORK/dict2" 2>&1 ) &&
   ! grep -q "legacy_status_alias" "$WORK/dict2" &&
   grep -q "^status: in-review" "$dict_card"; then
  pass "task-move: review → in-review без предупреждения"
else
  fail "review: код $?, $(cat "$WORK/dict2"), $(grep -m1 '^status:' "$dict_card")"
fi

# Флаг allow_legacy_status_aliases:false в board.json выключает приём синонима.
( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress --role reviewer >/dev/null 2>&1 )
# Флаг читается из доски того каталога, где запущен task-move: в работе это worktree.
printf '{"allow_legacy_status_aliases": false}\n' > "$dict_repo/worktrees/001/.kanban/board.json"
dict_code=0
( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 review >"$WORK/dict3" 2>&1 ) || dict_code=$?
if [[ "$dict_code" == "2" ]] && grep -q "unknown_status" "$WORK/dict3" && grep -q "allow_legacy_status_aliases" "$WORK/dict3"; then
  pass "task-move: с выключенным флагом review — unknown_status"
else
  fail "флаг алиасов: код $dict_code, $(cat "$WORK/dict3")"
fi
rm -f "$dict_repo/worktrees/001/.kanban/board.json"

# Карточка с неизвестным статусом: переход отвергается, пока статус не поправят.
awk '{ if ($0 == "status: in-progress") print "status: wip"; else print }' "$dict_card" > "$dict_card.tmp" &&
  mv "$dict_card.tmp" "$dict_card"
dict_code=0
( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 in-review --no-commit >"$WORK/dict4" 2>&1 ) || dict_code=$?
if [[ "$dict_code" == "2" ]] && grep -q "unknown_status" "$WORK/dict4" && grep -q "исправьте status" "$WORK/dict4"; then
  pass "task-move: карточка с неизвестным статусом отвергается с подсказкой"
else
  fail "карточка с wip: код $dict_code, $(cat "$WORK/dict4")"
fi
if ( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 in-review --force --no-commit >"$WORK/dict5" 2>&1 ) &&
   grep -q "^status: in-review" "$dict_card"; then
  pass "task-move: --force оставляет развязку для карточки с неизвестным статусом"
else
  fail "force: код $?, $(cat "$WORK/dict5"), $(grep -m1 '^status:' "$dict_card")"
fi

# dropped — канонический терминальный статус: карточку можно снять.
( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 dropped --no-commit >"$WORK/dict6" 2>&1 )
if grep -q "^status: dropped" "$dict_card"; then
  pass "task-move: dropped — канонический статус"
else
  fail "dropped: $(cat "$WORK/dict6" 2>/dev/null), $(grep -m1 '^status:' "$dict_card")"
fi
dict_code=0
( cd "$dict_repo/worktrees/001" && ./bin/task-move.sh 001 in-progress >"$WORK/dict7" 2>&1 ) || dict_code=$?
if [[ "$dict_code" == "3" ]] && grep -q "недопустимый переход" "$WORK/dict7"; then
  pass "task-move: dropped терминален — назад только осознанно"
else
  fail "dropped → in-progress: код $dict_code, $(cat "$WORK/dict7")"
fi

echo "== BOARD.md: внешний kanban_sync, снапшот и move (#100, ТЗ §5.3)"
# Доска с внешним генератором: плагин отчёт не пишет, зовёт `tools/kanban_sync`.
make_board_repo() {
  local dir="$1"
  mkdir -p "$dir/bin" "$dir/dsh-kanban/lib" "$dir/tools"
  ( cd "$dir" &&
    git init -q -b main . &&
    git config user.email test@example.com &&
    git config user.name test &&
    printf 'worktrees/\n**/.kanban/.sync/\n**/.kanban/.locks/\n' > .gitignore &&
    cp -p "$ROOT/bin/task-new.sh" "$ROOT/bin/task-move.sh" \
      "$ROOT/bin/board-refresh.sh" "$ROOT/bin/board-refresh.mjs" "$ROOT/bin/node.sh" \
      "$ROOT/bin/task-usage.sh" bin/ &&
    cp -p "$ROOT/dsh-kanban/lib/watcher-core.js" "$ROOT/dsh-kanban/lib/board-md.js" dsh-kanban/lib/ &&
    cp -p "$ROOT/dsh-kanban/test/fixtures/kanban_sync_stub.mjs" tools/kanban_sync.mjs &&
    git add . && git commit -qm init )
}

board_repo="$WORK/board"
make_board_repo "$board_repo"
( cd "$board_repo" && ./bin/task-new.sh "Задача с отчётом" --no-worktree >/dev/null 2>&1 )
if [[ ! -f "$board_repo/BOARD.md" ]]; then
  pass "BOARD.md не появляется сам: отчёт генерирует только внешний инструмент"
else
  fail "BOARD.md появился до вызова kanban_sync"
fi

if ( cd "$board_repo" && ./bin/task-move.sh 001 in-progress --owner sess-b --role worker --force >"$WORK/board1" 2>&1 ) &&
   grep -q "#001" "$board_repo/BOARD.md" && grep -q "sess-b" "$board_repo/BOARD.md" &&
   grep -q '^# BOARD — \.$' "$board_repo/BOARD.md"; then
  pass "move пересобирает BOARD внешним kanban_sync: карточка, владелец и метка «.» корневой доски"
else
  fail "BOARD после move: $(cat "$WORK/board1" 2>/dev/null | tail -3); $(head -3 "$board_repo/BOARD.md" 2>/dev/null)"
fi
if ( cd "$board_repo" && ./bin/board-refresh.sh --check >"$WORK/board2" 2>&1 ); then
  pass "kanban_sync --check после move: расхождений нет"
else
  fail "--check после move: код $?, $(tail -2 "$WORK/board2")"
fi
if [[ -f "$board_repo/.kanban/.sync/board-snapshot.json" ]]; then
  pass "после пересборки снят снапшот BOARD"
else
  fail "нет снапшота .kanban/.sync/board-snapshot.json"
fi

# #104: карточка и BOARD — одним коммитом, дерево после move чистое.
if [[ -z "$(git -C "$board_repo" status --porcelain)" ]]; then
  pass "#104: после move дерево чистое (карточка и BOARD закоммичены)"
else
  fail "#104: грязное дерево после move: $(git -C "$board_repo" status --porcelain | head -3 | tr '\n' ' ')"
fi
move_files="$(git -C "$board_repo" show --name-only --format= HEAD | tr '\n' ' ')"
if [[ "$move_files" == *".kanban/tasks/001.md"* && "$move_files" == *"BOARD.md"* ]]; then
  pass "#104: один коммит несёт карточку и BOARD.md ($move_files)"
else
  fail "#104: в коммите нет обоих путей: $move_files"
fi

# Чужая правка в дереве не должна уехать вместе с карточкой (нет git add -A).
printf 'local change\n' >> "$board_repo/app.txt"
if ( cd "$board_repo" && ./bin/task-move.sh 001 in-review --role worker >"$WORK/board11" 2>&1 ); then
  moved_files="$(git -C "$board_repo" show --name-only --format= HEAD | tr '\n' ' ')"
  if [[ "$moved_files" == *"app.txt"* ]]; then
    fail "#104: чужая правка попала в коммит move"
  elif [[ -z "$(git -C "$board_repo" status --porcelain -- app.txt)" ]]; then
    fail "#104: чужая правка потерялась из дерева"
  elif [[ "$moved_files" == *".kanban/tasks/001.md"* && "$moved_files" == *"BOARD.md"* ]]; then
    pass "#104: второй move тоже коммитит карточку и BOARD, чужая правка остаётся в дереве"
  else
    fail "#104: второй коммит без карточки/BOARD: $moved_files"
  fi
else
  fail "#104: второй move упал: $(tail -2 "$WORK/board11")"
fi
git -C "$board_repo" checkout -- app.txt

# Ручная правка отчёта: сверка падает и показывает следы затирания.
printf '# BOARD — .\n' > "$board_repo/BOARD.md"
board_code=0
( cd "$board_repo" && ./bin/board-refresh.sh --check >"$WORK/board3" 2>&1 ) || board_code=$?
if [[ "$board_code" == "1" ]] && grep -q "затёрт" "$WORK/board3" && ! grep -q "потерян заголовок" "$WORK/board3"; then
  pass "затёртый BOARD виден диффом (--check код 1), метка «.» ложной ошибкой не считается"
else
  fail "затирание: код $board_code, $(tail -3 "$WORK/board3")"
fi
if ( cd "$board_repo" && ./bin/board-refresh.sh >"$WORK/board4" 2>&1 ) &&
   ( cd "$board_repo" && ./bin/board-refresh.sh --check >/dev/null 2>&1 ) &&
   grep -q "#001" "$board_repo/BOARD.md"; then
  pass "пересборка возвращает честный BOARD, --check снова 0"
else
  fail "восстановление BOARD: $(tail -2 "$WORK/board4")"
fi

# Раскладка aif-project: инструмент в корне репозитория, доска — подкаталог.
board_layout="$WORK/board-layout"
mkdir -p "$board_layout/backend/bin" "$board_layout/backend/dsh-kanban/lib" \
         "$board_layout/bin" "$board_layout/dsh-kanban/lib" "$board_layout/tools"
( cd "$board_layout" &&
  git init -q -b main . &&
  git config user.email test@example.com &&
  git config user.name test &&
  printf 'worktrees/\n**/.kanban/.sync/\n**/.kanban/.locks/\n' > .gitignore &&
  cp -p "$ROOT/bin/task-new.sh" "$ROOT/bin/task-move.sh" \
    "$ROOT/bin/board-refresh.sh" "$ROOT/bin/board-refresh.mjs" "$ROOT/bin/node.sh" \
    "$ROOT/bin/task-usage.sh" bin/ &&
  cp -p "$ROOT/dsh-kanban/lib/watcher-core.js" "$ROOT/dsh-kanban/lib/board-md.js" dsh-kanban/lib/ &&
  cp -p "$ROOT/bin/board-refresh.sh" "$ROOT/bin/board-refresh.mjs" "$ROOT/bin/node.sh" \
    "$ROOT/bin/task-move.sh" "$ROOT/bin/task-usage.sh" backend/bin/ &&
  cp -p "$ROOT/dsh-kanban/lib/watcher-core.js" "$ROOT/dsh-kanban/lib/board-md.js" backend/dsh-kanban/lib/ &&
  cp -p "$ROOT/dsh-kanban/test/fixtures/kanban_sync_stub.mjs" tools/kanban_sync.mjs &&
  git add . && git commit -qm init )
mkdir -p "$board_layout/backend/.kanban/tasks"
printf -- "---\nid: \"001\"\ntitle: Подкаталожная доска\nstatus: todo\nowner: \"sess-l\"\nrole: worker\n---\n" \
  > "$board_layout/backend/.kanban/tasks/001.md"
if ( cd "$board_layout/backend" && ./bin/task-move.sh 001 in-progress --owner sess-l --role worker >"$WORK/board9" 2>&1 ) &&
   grep -q "#001" "$board_layout/backend/BOARD.md" &&
   grep -q '^# BOARD — backend$' "$board_layout/backend/BOARD.md" &&
   [[ ! -f "$board_layout/BOARD.md" ]]; then
  pass "доска в подкаталоге: инструмент найден в корне репозитория, отчёт с меткой backend"
else
  fail "подкаталожная доска: $(tail -3 "$WORK/board9" 2>/dev/null); $(head -3 "$board_layout/backend/BOARD.md" 2>/dev/null)"
fi
if ( cd "$board_layout/backend" && ./bin/board-refresh.sh --check >"$WORK/board10" 2>&1 ); then
  pass "подкаталожная доска: kanban_sync --check = 0 после move"
else
  fail "--check подкаталожной доски: код $?, $(tail -2 "$WORK/board10")"
fi
if [[ -z "$(git -C "$board_layout" status --porcelain)" ]] &&
   git -C "$board_layout" show --name-only --format= HEAD | grep -qx "backend/BOARD.md"; then
  pass "#104: подкаталожная доска коммитит card+BOARD, дерево чистое"
else
  fail "#104: подкаталожная доска: $(git -C "$board_layout" status --porcelain | head -3 | tr '\n' ' ')"
fi

# Неигнорируемый .kanban/.sync/: снапшот не пишется, дерево остаётся чистым.
board_nosync="$WORK/board-nosync"
make_board_repo "$board_nosync"
printf 'worktrees/\n**/.kanban/.locks/\n' > "$board_nosync/.gitignore"
( cd "$board_nosync" && git add .gitignore && git commit -qm "ignore: только worktrees и замки" )
( cd "$board_nosync" && ./bin/task-new.sh "Без игнора снапшота" --no-worktree >/dev/null 2>&1 )
if ( cd "$board_nosync" && ./bin/task-move.sh 001 in-progress --owner sess-n --role worker --force >"$WORK/board12" 2>&1 ) &&
   [[ ! -d "$board_nosync/.kanban/.sync" ]] &&
   [[ -z "$(git -C "$board_nosync" status --porcelain)" ]] &&
   git -C "$board_nosync" show --name-only --format= HEAD | grep -qx ".kanban/tasks/001.md" &&
   git -C "$board_nosync" show --name-only --format= HEAD | grep -qx "BOARD.md"; then
  pass "#104: .kanban/.sync/ не в .gitignore — снапшот не пишется, дерево чистое, карточка+BOARD в коммите"
else
  fail "#104: неигнорируемый снапшот: $(tail -3 "$WORK/board12" 2>/dev/null); дерево: $(git -C "$board_nosync" status --porcelain | head -3 | tr '\n' ' ')"
fi

# BOARD.md, который проект игнорирует: отчёт пересобирается, но не коммитится.
board_ignored="$WORK/board-ignored"
make_board_repo "$board_ignored"
printf 'BOARD.md\n' >> "$board_ignored/.gitignore"
( cd "$board_ignored" && git add .gitignore && git commit -qm "ignore: BOARD.md" )
( cd "$board_ignored" && ./bin/task-new.sh "BOARD в игноре" --no-worktree >/dev/null 2>&1 )
if ( cd "$board_ignored" && ./bin/task-move.sh 001 in-progress --owner sess-o --role worker --force >"$WORK/board13" 2>&1 ) &&
   grep -q "#001" "$board_ignored/BOARD.md" &&
   [[ -z "$(git -C "$board_ignored" status --porcelain)" ]] &&
   ! git -C "$board_ignored" show --name-only --format= HEAD | grep -qx "BOARD.md" &&
   git -C "$board_ignored" show --name-only --format= HEAD | grep -qx ".kanban/tasks/001.md"; then
  pass "#104: игнорируемый BOARD.md пересобран, но не коммитится; дерево чистое"
else
  fail "#104: игнорируемый BOARD: $(tail -3 "$WORK/board13" 2>/dev/null); дерево: $(git -C "$board_ignored" status --porcelain | head -3 | tr '\n' ' ')"
fi

# --no-board не запускает внешний инструмент.
board_repo2="$WORK/board-noboard"
make_board_repo "$board_repo2"
( cd "$board_repo2" && ./bin/task-new.sh "Без отчёта" --no-worktree >/dev/null 2>&1 )
( cd "$board_repo2" && ./bin/task-move.sh 001 in-progress --owner sess-c --role worker --force --no-board >"$WORK/board5" 2>&1 )
if [[ ! -f "$board_repo2/BOARD.md" ]]; then
  pass "--no-board: внешний kanban_sync не вызывается"
else
  fail "--no-board всё равно пересобрал BOARD"
fi
noboard_files="$(git -C "$board_repo2" show --name-only --format= HEAD | tr '\n' ' ')"
if [[ "$noboard_files" == *".kanban/tasks/001.md"* && "$noboard_files" != *"BOARD.md"* ]]; then
  pass "#104: без пересборки коммитится только карточка"
else
  fail "#104: --no-board коммит: $noboard_files"
fi

# Сбой внешнего инструмента не ломает move: предупреждение, карточка переехала.
board_repo3="$WORK/board-fail"
make_board_repo "$board_repo3"
( cd "$board_repo3" && ./bin/task-new.sh "Сбой отчёта" --no-worktree >/dev/null 2>&1 )
board_code=0
( cd "$board_repo3" && STUB_FAIL=1 ./bin/task-move.sh 001 in-progress --owner sess-d --role worker --force >"$WORK/board6" 2>&1 ) || board_code=$?
if [[ "$board_code" == "0" ]] && grep -q "^status: in-progress" "$board_repo3/.kanban/tasks/001.md" &&
   grep -q "BOARD.md не пересобран" "$WORK/board6"; then
  pass "сбой kanban_sync: move выполнен, предупреждение видно, карточка переехала"
else
  fail "сбой инструмента: код $board_code, $(tail -3 "$WORK/board6")"
fi
failed_files="$(git -C "$board_repo3" show --name-only --format= HEAD | tr '\n' ' ')"
if [[ "$failed_files" == *".kanban/tasks/001.md"* && "$failed_files" != *"BOARD.md"* ]]; then
  pass "#104: при сбое инструмента коммитится только карточка"
else
  fail "#104: сбой инструмента, коммит: $failed_files"
fi

# Нет внешнего инструмента — BOARD просто не ведётся, это не ошибка.
board_repo4="$WORK/board-none"
make_board_repo "$board_repo4"
rm -f "$board_repo4/tools/kanban_sync.mjs"
if ( cd "$board_repo4" && ./bin/task-new.sh "Без генератора" --no-worktree >/dev/null 2>&1 ) &&
   ( cd "$board_repo4" && ./bin/task-move.sh 001 in-progress --owner sess-e --role worker --force >"$WORK/board7" 2>&1 ) &&
   ( cd "$board_repo4" && ./bin/board-refresh.sh >"$WORK/board8" 2>&1 ) &&
   grep -q "kanban_sync не найден" "$WORK/board8"; then
  pass "без внешнего kanban_sync: move и board-refresh работают, отчёт не ведётся"
else
  fail "без инструмента: $(tail -3 "$WORK/board7" "$WORK/board8" 2>/dev/null)"
fi

# В рабочем дереве BOARD основного чекаута не трогаем: карточка ещё не слита.
board_repo5="$WORK/board-worktree"
make_board_repo "$board_repo5"
( cd "$board_repo5" && ./bin/task-new.sh "В ветке" --owner sess-f >/dev/null 2>&1 )
( cd "$board_repo5/worktrees/001" && ./bin/task-move.sh 001 in-progress --owner sess-f --role worker >/dev/null 2>&1 )
if [[ ! -f "$board_repo5/BOARD.md" ]] && [[ ! -f "$board_repo5/worktrees/001/BOARD.md" ]]; then
  pass "move в worktree не запускает kanban_sync: отчёт основного чекаута не тронут"
else
  fail "worktree пересобрал BOARD"
fi

echo "== архив карточек: dropped → .kanban/archive (#096, ТЗ §5.5)"
# Доска с внешним генератором BOARD: архив снимает карточку и пересобирает отчёт.
make_archive_repo() {
  local dir="$1"
  mkdir -p "$dir/bin" "$dir/dsh-kanban/lib" "$dir/tools"
  ( cd "$dir" &&
    git init -q -b main . &&
    git config user.email test@example.com &&
    git config user.name test &&
    printf 'worktrees/\n**/.kanban/.sync/\n**/.kanban/.locks/\n' > .gitignore &&
    cp -p "$ROOT/bin/task-new.sh" "$ROOT/bin/task-move.sh" \
      "$ROOT/bin/task-archive.sh" "$ROOT/bin/task-archive.mjs" \
      "$ROOT/bin/board-refresh.sh" "$ROOT/bin/board-refresh.mjs" "$ROOT/bin/node.sh" \
      "$ROOT/bin/task-usage.sh" bin/ &&
    cp -p "$ROOT/dsh-kanban/lib/watcher-core.js" "$ROOT/dsh-kanban/lib/board-md.js" \
      "$ROOT/dsh-kanban/lib/archive.js" dsh-kanban/lib/ &&
    cp -p "$ROOT/dsh-kanban/test/fixtures/kanban_sync_stub.mjs" tools/kanban_sync.mjs &&
    printf 'app\n' > app.txt &&
    git add . && git commit -qm init )
}

archive_repo="$WORK/archive"
make_archive_repo "$archive_repo"
( cd "$archive_repo" && ./bin/task-new.sh "Снимаемая задача" --no-worktree >/dev/null 2>&1 )
( cd "$archive_repo" && ./bin/task-new.sh "Соседняя задача" --no-worktree >/dev/null 2>&1 &&
  git add .kanban/tasks/002.md && git commit -qm "card 002" )
( cd "$archive_repo" && ./bin/task-move.sh 001 in-progress --owner sess-a --role worker --force >/dev/null 2>&1 )

# Архив — только для dropped: живую карточку не снимаем.
archive_code=0
( cd "$archive_repo" && ./bin/task-archive.sh 001 --reason "не то" >"$WORK/arch1" 2>&1 ) || archive_code=$?
if [[ "$archive_code" == "1" ]] && grep -q "архив — для dropped" "$WORK/arch1" && grep -q "task-move.sh 001 dropped" "$WORK/arch1"; then
  pass "архив: карточку в работе не снимают, подсказка «сначала dropped»"
else
  fail "архив живой карточки: код $archive_code, $(cat "$WORK/arch1")"
fi

# Причина обязательна.
archive_code=0
( cd "$archive_repo" && ./bin/task-move.sh 001 dropped --note "дубль #002" >/dev/null 2>&1 &&
  ./bin/task-archive.sh 001 >"$WORK/arch2" 2>&1 ) || archive_code=$?
if [[ "$archive_code" == "2" ]] && grep -q -- "--reason" "$WORK/arch2"; then
  pass "архив: без причины отказ с подсказкой"
else
  fail "архив без причины: код $archive_code, $(cat "$WORK/arch2")"
fi

# Снятие в архив: запись с причиной/заменой, карточка ушла с доски, всё в git.
archive_code=0
( cd "$archive_repo" && ./bin/task-archive.sh 001 --reason "дубль #002" --replaced-by 002 >"$WORK/arch3" 2>&1 ) || archive_code=$?
if [[ "$archive_code" == "0" ]] &&
   [[ -f "$archive_repo/.kanban/archive/001.md" ]] &&
   [[ ! -f "$archive_repo/.kanban/tasks/001.md" ]] &&
   [[ -d "$archive_repo/.kanban/tasks" ]]; then
  pass "архив: карточка переехала в .kanban/archive/001.md, каталог карточек на месте"
else
  fail "архив: код $archive_code, $(tail -3 "$WORK/arch3")"
fi
archived_text="$(cat "$archive_repo/.kanban/archive/001.md")"
if grep -q '^status: dropped' <<<"$archived_text" &&
   grep -q '^archive_reason: дубль #002' <<<"$archived_text" &&
   grep -q '^replaced_by: 002' <<<"$archived_text" &&
   grep -q '^archived: ' <<<"$archived_text" &&
   grep -q 'Архив: дубль #002 (заменена на #002)' <<<"$archived_text"; then
  pass "архивная запись: статус, время, причина, ссылка на замену"
else
  fail "архивная запись: $(head -14 "$archive_repo/.kanban/archive/001.md")"
fi
if [[ -z "$(git -C "$archive_repo" status --porcelain)" ]] &&
   git -C "$archive_repo" show --name-only --format= HEAD | grep -qx ".kanban/archive/001.md" &&
   [[ -z "$(git -C "$archive_repo" ls-files -- .kanban/tasks/001.md)" ]]; then
  pass "архив: один коммит (запись в архиве + удаление с доски), дерево чистое"
else
  fail "архив-коммит: $(git -C "$archive_repo" status --porcelain | head -3 | tr '\n' ' ')"
fi
history_commits="$(git -C "$archive_repo" log --follow --oneline -- .kanban/archive/001.md | wc -l | tr -d ' ')"
if (( history_commits >= 2 )); then
  pass "архив: git --follow показывает историю карточки ($history_commits коммита)"
else
  fail "история архива: коммитов $history_commits"
fi
if ( cd "$archive_repo" && ./bin/board-refresh.sh --check >"$WORK/arch4" 2>&1 ); then
  pass "архив: BOARD пересобран без снятой карточки (--check = 0)"
else
  fail "BOARD после архива: $(tail -2 "$WORK/arch4")"
fi

# Повторный архив не перезаписывает историю.
archive_code=0
( cd "$archive_repo" && ./bin/task-archive.sh 001 --reason "ещё раз" >"$WORK/arch5" 2>&1 ) || archive_code=$?
if [[ "$archive_code" == "1" ]] && grep -q "уже в архиве" "$WORK/arch5"; then
  pass "архив: повторное снятие отвергается (история не перезаписывается)"
else
  fail "повторный архив: код $archive_code, $(cat "$WORK/arch5")"
fi

# --no-commit: запись и удаление остаются в дереве на ручной коммит.
( cd "$archive_repo" && ./bin/task-move.sh 002 dropped --note "снята" >/dev/null 2>&1 &&
  ./bin/task-archive.sh 002 --reason "снята" --no-commit >"$WORK/arch6" 2>&1 )
if [[ -f "$archive_repo/.kanban/archive/002.md" ]] &&
   [[ ! -f "$archive_repo/.kanban/tasks/002.md" ]] &&
   [[ -n "$(git -C "$archive_repo" status --porcelain)" ]] &&
   ! git -C "$archive_repo" show --name-only --format= HEAD | grep -qx ".kanban/archive/002.md"; then
  pass "--no-commit: архив и удаление в дереве, но не в коммите"
else
  fail "--no-commit: $(git -C "$archive_repo" status --porcelain | head -3 | tr '\n' ' ')"
fi
( cd "$archive_repo" && git add -A && git commit -qm "kanban(002): archive" )

# Валидатор: физическое удаление без архива — ошибка, архив её снимает.
printf -- "---\nid: \"003\"\ntitle: Потерянная\nstatus: todo\n---\n" > "$archive_repo/.kanban/tasks/003.md"
( cd "$archive_repo" && ./bin/board-refresh.sh >/dev/null 2>&1 &&
  git add .kanban/tasks/003.md BOARD.md && git commit -qm "card 003" )
rm -f "$archive_repo/.kanban/tasks/003.md"
doctor_code=0
"$ROOT/bin/doctor.sh" --project "$archive_repo" >"$WORK/arch7" 2>&1 || doctor_code=$?
if [[ "$doctor_code" == "2" ]] && grep -q "удалены без архива: #003" "$WORK/arch7" && grep -q "task-archive.sh" "$WORK/arch7"; then
  pass "валидатор: физическое удаление карточки — fail с подсказкой"
else
  fail "валидатор удаления: код $doctor_code, $(grep -A1 архив "$WORK/arch7" | head -2)"
fi
( cd "$archive_repo" && git checkout -q HEAD -- .kanban/tasks/003.md )
doctor_code=0
"$ROOT/bin/doctor.sh" --project "$archive_repo" >"$WORK/arch8" 2>&1 || doctor_code=$?
if ! grep -q "удалены без архива" "$WORK/arch8"; then
  pass "валидатор: восстановленная карточка больше не считается удалённой"
else
  fail "валидатор после восстановления: код $doctor_code, $(grep -A1 архив "$WORK/arch8" | head -2)"
fi

echo
if (( failures == 0 )); then
  echo "scripts: все проверки прошли (оболочка: $("$SYS_BASH" --version | head -1))"
else
  echo "scripts: провалов $failures" >&2
  exit 1
fi
