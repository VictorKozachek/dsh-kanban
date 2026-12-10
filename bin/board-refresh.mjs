#!/usr/bin/env node
/**
 * BOARD.md: пересборка внешним `kanban_sync` и сверка снапшотом (#100, ТЗ §5.3).
 *
 *   bin/board-refresh.sh                     # пересобрать BOARD и сверить
 *   bin/board-refresh.sh --check             # только сверка (kanban_sync --dir <доска> --check)
 *   bin/board-refresh.sh --json              # машинный результат
 *   bin/board-refresh.sh --root DIR          # доска другого проекта
 *   bin/board-refresh.sh --tool PATH         # явный путь к внешнему sync
 *   bin/board-refresh.sh --no-lock           # вызывающий уже держит `.kanban/.lock`
 *   bin/board-refresh.sh --timeout 30        # секунды на внешний инструмент
 *   bin/board-refresh.sh --no-snapshot       # не обновлять снапшот после пересборки
 *
 * Коды выхода: 0 — BOARD в порядке (или внешний sync в проекте не используется),
 * 1 — расхождение/следы затирания, 2 — неверные аргументы, 3 — доска занята
 * другой записью (`.kanban/.lock`), 4 — внешний инструмент упал.
 *
 * Плагин BOARD не генерирует: источник — `aif-project/tools/kanban_sync.py`
 * (решение владельца 03.12). Здесь только вызов, проверка и снапшот-дифф.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { readBoard, syncBoard } from "../dsh-kanban/lib/board-md.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, "..");

let root = project;
let mode = "refresh";
let asJson = false;
let tool = "";
let timeoutMs = 60000;
let useLock = true;
let keepSnapshot = true;
let quiet = false;
const args = process.argv.slice(2);

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--check") mode = "check";
  else if (arg === "--json") asJson = true;
  else if (arg === "--no-lock") useLock = false;
  else if (arg === "--no-snapshot") keepSnapshot = false;
  else if (arg === "--quiet") quiet = true;
  else if (arg === "--root") {
    const value = args[index + 1];
    if (!value || value.startsWith("-")) {
      console.error("--root требует каталог: --root DIR");
      process.exit(2);
    }
    root = path.resolve(value);
    index += 1;
  } else if (arg === "--tool") {
    tool = args[index + 1] ?? "";
    if (tool === "" || tool.startsWith("-")) {
      console.error("--tool требует путь к внешнему kanban_sync");
      process.exit(2);
    }
    index += 1;
  } else if (arg === "--timeout") {
    const seconds = Number(args[index + 1]);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      console.error("--timeout требует положительное число секунд");
      process.exit(2);
    }
    timeoutMs = Math.round(seconds * 1000);
    index += 1;
  } else if (arg === "-h" || arg === "--help") {
    console.log("BOARD.md: пересборка внешним kanban_sync и сверка снапшотом.");
    console.log("");
    console.log("  bin/board-refresh.sh                 # пересобрать и сверить");
    console.log("  bin/board-refresh.sh --check         # только сверка (--dir <доска> --check)");
    console.log("  bin/board-refresh.sh --json          # машинный результат");
    console.log("  bin/board-refresh.sh --root DIR      # доска другого проекта");
    console.log("  bin/board-refresh.sh --tool PATH     # явный путь к kanban_sync");
    console.log("  bin/board-refresh.sh --timeout SEC   # таймаут внешнего инструмента");
    console.log("  bin/board-refresh.sh --no-lock       # вызывающий держит .kanban/.lock");
    console.log("  bin/board-refresh.sh --quiet         # молчать при успехе (для task-move)");
    process.exit(0);
  } else {
    console.error(`неизвестный аргумент: ${arg}`);
    process.exit(2);
  }
}

if (!fs.existsSync(path.join(root, ".kanban"))) {
  console.error(`нет каталога доски: ${path.join(root, ".kanban")}`);
  process.exit(2);
}

/** Замок доски (ТЗ §5.1): BOARD пишут внешние writer'ы, их надо развести. */
function acquireLock() {
  if (!useLock) return { token: "", release: () => {} };
  const locker = path.join(root, "bin", "board-lock.mjs");
  if (!fs.existsSync(locker)) return { token: "", release: () => {} };
  const result = spawnSync(process.execPath, [locker, "acquire", "--root", root, "--session", process.env.DSH_SESSION_ID ?? "", "--ttl", "120"], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    const text = String(result.stderr ?? "").trim() || "board_locked: доска занята другой записью";
    if (asJson) console.log(JSON.stringify({ ok: false, locked: true, message: text }, null, 2));
    else console.error(text);
    process.exit(3);
  }
  const token = String(result.stdout ?? "").trim();
  const release = () => {
    if (token === "") return;
    spawnSync(process.execPath, [locker, "release", "--root", root, "--token", token], { encoding: "utf8" });
  };
  return { token, release };
}

const lock = acquireLock();
let outcome;
try {
  outcome = await syncBoard({
    root,
    config: tool === "" ? {} : { boardSync: tool },
    mode,
    timeoutMs,
    writeSnapshot: keepSnapshot,
  });
} finally {
  lock.release();
}

if (asJson) {
  console.log(JSON.stringify({ root, ...outcome }, null, 2));
} else if (quiet) {
  // Тихий режим для `bin/task-move.sh`: успех молчит, отказ — предупреждением.
  if (!outcome.ok) console.error(`BOARD: ${outcome.message}`);
} else {
  const toolText = outcome.tool ? outcome.tool.path : "нет";
  console.log(`доска: ${root}`);
  console.log(`внешний kanban_sync: ${toolText}`);
  console.log(`режим: ${mode === "check" ? "сверка" : "пересборка"}`);
  if (readBoard(root) === null) console.log("BOARD.md: файла нет");
  console.log(`результат: ${outcome.message}`);
  const diff = outcome.diff;
  if (diff.available) {
    console.log(
      `снапшот: ${diff.snapshotAt || "?"} · было ${diff.snapshotLines} строк, сейчас ${diff.present ? diff.lines : 0}` +
        (diff.changed ? ` · расходится (−${diff.removed} / +${diff.added})` : " · совпадает"),
    );
  } else if (outcome.snapshotSkipped === "path-not-ignored") {
    console.log("снапшот: пропущен — .kanban/.sync/ не в .gitignore (добавьте **/.kanban/.sync/)");
  } else if (outcome.snapshotSkipped === "disabled") {
    console.log("снапшот: отключён (--no-snapshot)");
  } else {
    console.log("снапшот: ещё не снят (появится после первой пересборки)");
  }
  if (outcome.metadata?.titleEmpty) console.log("метаданные: заголовок BOARD пуст («BOARD —» без метки)");
  if (outcome.metadata?.ownersMissing?.length) {
    console.log(`метаданные: в BOARD нет владельцев: ${outcome.metadata.ownersMissing.join(", ")}`);
  }
}

if (outcome.timedOut) process.exit(4);
if (!outcome.ok) {
  // `--check` с кодом 1 — это расхождение BOARD с карточками (нормальный ответ
  // инструмента), а не его падение: для CI важен отдельный код 1.
  if (outcome.mode === "check" && outcome.code === 1) process.exit(1);
  if (outcome.code !== 0) process.exit(4);
  process.exit(1);
}
process.exit(0);
