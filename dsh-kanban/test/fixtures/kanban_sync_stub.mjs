#!/usr/bin/env node
/**
 * Заглушка внешнего `kanban_sync` для тестов плагина (#100).
 *
 * Плагин BOARD не генерирует — источник `aif-project/tools/kanban_sync.py`.
 * Здесь его поведение воспроизводится ровно в нужном объёме:
 *
 *   node kanban_sync_stub.mjs --dir DIR          # пересобрать BOARD.md доски
 *   node kanban_sync_stub.mjs --dir DIR --check  # сверить, код 1 при расхождении
 *
 * Раскладка как в aif-project: инструмент лежит в корне репозитория
 * (`tools/kanban_sync.mjs`), доски — подкаталоги, и метка доски — путь от корня
 * (`backend`), а у корневой доски — `.` (как в kanban_sync.py:295).
 *
 * Переменные окружения для тестов:
 *   STUB_FAIL=1      — упасть (stderr + код 2), проверка «move не ломается»;
 *   STUB_SLEEP_MS=N  — проспать N мс (проверка таймаута);
 *   STUB_NO_OWNER=1  — не печатать владельцев (проверка метаданных BOARD);
 *   STUB_EMPTY_TITLE=1 — печатать «# BOARD —» без метки (пустой заголовок).
 */
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const flagValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : "";
};
// Корень «репозитория» — каталог над tools/, как у aif-project (`Path(__file__).parents[1]`).
const TOOL_ROOT = path.dirname(path.dirname(fs.realpathSync(process.argv[1])));
let boardRoot = path.resolve(TOOL_ROOT, flagValue("--dir") || ".");
// На macOS /tmp — симлинк: приводим к реальному пути, иначе метка «уезжает»
// относительно корня инструмента.
try {
  boardRoot = fs.realpathSync(boardRoot);
} catch {
  /* каталога нет — ниже это станет ошибкой */
}
const label = path.relative(TOOL_ROOT, boardRoot) || ".";
const tasksDir = path.join(boardRoot, ".kanban", "tasks");
const boardFile = path.join(boardRoot, "BOARD.md");

if (!args.includes("--dir") && !args.includes("--all")) {
  console.error("kanban_sync stub: нужен --dir или --all");
  process.exit(2);
}
if (process.env.STUB_FAIL === "1") {
  console.error("kanban_sync stub: смоделированный сбой генератора");
  process.exit(2);
}
if (Number(process.env.STUB_SLEEP_MS ?? 0) > 0) {
  await new Promise((done) => setTimeout(done, Number(process.env.STUB_SLEEP_MS)));
}

function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const data = {};
  if (!match) return data;
  for (const line of match[1].split(/\r?\n/)) {
    const cut = line.indexOf(":");
    if (cut <= 0) continue;
    const key = line.slice(0, cut).trim();
    let value = line.slice(cut + 1).trim();
    if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') value = value.slice(1, -1);
    data[key] = value;
  }
  return data;
}

const cards = [];
try {
  for (const name of fs.readdirSync(tasksDir).sort()) {
    if (!name.endsWith(".md") || name === "README.md") continue;
    const data = frontMatter(fs.readFileSync(path.join(tasksDir, name), "utf8"));
    if (!data.id) continue;
    cards.push({ id: String(data.id), title: data.title ?? "", status: data.status ?? "", owner: data.owner ?? "" });
  }
} catch {
  console.error(`kanban_sync stub: нет каталога карточек ${tasksDir}`);
  process.exit(2);
}

const STATUSES = ["backlog", "todo", "in-progress", "in-review", "testing", "ready", "merged", "blocked", "dropped"];
const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
for (const card of cards) if (counts[card.status] !== undefined) counts[card.status] += 1;

const titleLabel = process.env.STUB_EMPTY_TITLE === "1" ? "" : label;
const lines = [`# BOARD — ${titleLabel}`, "", "## Счётчики", ""];
for (const status of STATUSES) lines.push(`- ${status}: ${counts[status]}`);
lines.push("", "## Карточки", "");
for (const card of cards) {
  const owner = process.env.STUB_NO_OWNER === "1" ? "—" : card.owner || "—";
  lines.push(`- #${card.id} [${card.status}] ${card.title} — ${owner}`);
}
const text = lines.join("\n") + "\n";

if (args.includes("--check")) {
  let current = "";
  try {
    current = fs.readFileSync(boardFile, "utf8");
  } catch {
    console.error("kanban_sync stub: BOARD.md отсутствует");
    process.exit(1);
  }
  if (current !== text) {
    const expected = new Set(text.split("\n"));
    const actual = new Set(current.split("\n"));
    const missing = [...expected].filter((line) => !actual.has(line)).length;
    console.error(`kanban_sync stub: расхождений ${missing}`);
    process.exit(1);
  }
  console.log("kanban_sync stub: расхождений нет");
  process.exit(0);
}

fs.writeFileSync(boardFile, text);
console.log(`kanban_sync stub: BOARD.md пересобран (${cards.length} карточек)`);
