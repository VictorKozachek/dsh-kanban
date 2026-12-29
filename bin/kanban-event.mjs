#!/usr/bin/env node
/**
 * Журнал событий доски (ТЗ §5.7, карточка #101): дописать одно событие в
 * `.kanban/.events/<UTC-сутки>.jsonl`.
 *
 *   node bin/kanban-event.mjs --root DIR --type card.status_changed \
 *        --card 007 --from todo --to in-progress --actor "$DSH_SESSION_ID" \
 *        [--owner ID] [--role R] [--status S] [--title T] [--spec NNN] \
 *        [--tracker ID] [--worktree PATH] [--field key=value]... [--bool key]...
 *
 * Пишут его скрипты набора (`task-new`, `task-move`, `task-archive`,
 * `board-lock`) через `bin/kanban-event.sh`; ошибка журнала не должна ломать
 * сам переход, поэтому скрипты зовут его как `|| true`.
 *
 * Коды выхода: 0 — записано, 1 — ошибка записи, 2 — аргументы.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { appendEvent } from "../dsh-kanban/lib/events.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, "..");

const args = process.argv.slice(2);
const valueOf = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? String(args[index + 1] ?? "") : "";
};
const allOf = (name) => {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    if (index + 1 >= args.length || String(args[index + 1]).startsWith("--")) {
      console.error(`kanban-event: ${name} требует значения`);
      process.exit(2);
    }
    values.push(String(args[index + 1]));
    index += 1;
  }
  return values;
};

if (args.includes("-h") || args.includes("--help")) {
  console.log("Журнал событий доски: node bin/kanban-event.mjs --root DIR --type TYPE [--card ID] [...]");
  console.log("Файл: <доска>/.kanban/.events/<UTC-дата>.jsonl (из рабочего дерева — журнал основного чекаута).");
  process.exit(0);
}

let root = project;
if (args.includes("--root")) {
  root = path.resolve(valueOf("--root"));
  if (!fs.existsSync(path.join(root, ".kanban"))) {
    console.error(`kanban-event: нет доски в ${root}`);
    process.exit(2);
  }
}
const type = valueOf("--type");
if (type === "") {
  console.error("kanban-event: --type обязателен");
  process.exit(2);
}

const event = { type };
const flags = {
  "--card": "card",
  "--actor": "actor",
  "--owner": "owner",
  "--role": "role",
  "--from": "from",
  "--to": "to",
  "--status": "status",
  "--title": "title",
  "--spec": "spec",
  "--tracker": "tracker",
  "--worktree": "worktree",
  "--reason": "reason",
  "--session": "session",
  "--kind": "kind",
  "--error": "error",
  "--key": "key",
  "--state": "lastStatus",
};
for (const [flag, key] of Object.entries(flags)) {
  if (args.includes(flag)) event[key] = valueOf(flag);
}
for (const field of allOf("--field")) {
  const at = field.indexOf("=");
  if (at <= 0) {
    console.error(`kanban-event: --field ожидает key=value, получено «${field}»`);
    process.exit(2);
  }
  event[field.slice(0, at)] = field.slice(at + 1);
}
for (const key of allOf("--bool")) event[key] = true;

try {
  appendEvent(root, event);
} catch (error) {
  console.error(`kanban-event: не записал событие ${type}: ${error?.message ?? error}`);
  process.exit(1);
}
