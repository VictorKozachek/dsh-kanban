/**
 * Чтение карточек доски для метрик, API и валидации (карточка #101).
 *
 * Правила те же, что у доски в GUI и `bin/board-status.mjs`: основная доска
 * `.kanban/tasks` + карточки открытых задач из `worktrees/<id>`/`.worktrees/<id>`
 * (берётся только одноимённая карточка), побеждает более свежий `updated`, при
 * равенстве — карточка из ветки. Статус разбирается общим закрытым словарём:
 * неизвестный не подменяется на `todo`, а виден как `statusError`.
 */
import fs from "node:fs";
import path from "node:path";

import { isNewer, snapshotCards, statusOptionsFromBoard } from "./watcher-core.js";
import { isArtifactName } from "./board-ignore.js";

/** Настройки статусов из `.kanban/board.json` (нет/битый — умолчания). */
export function readBoardStatusOptions(root) {
  try {
    return statusOptionsFromBoard(JSON.parse(fs.readFileSync(path.join(String(root), ".kanban", "board.json"), "utf8")));
  } catch {
    return statusOptionsFromBoard(null);
  }
}

function readCardEntries(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]);
}

/**
 * Слить карточки доски: основная + рабочие деревья.
 *
 * @returns массив карточек (с `source: "worktree"` у взятых из ветки), по id;
 *   `null` — каталога `.kanban/tasks` нет (доски нет).
 */
export function readBoardCards(root) {
  const target = path.resolve(String(root));
  const tasksDir = path.join(target, ".kanban", "tasks");
  if (!fs.existsSync(tasksDir)) return null;
  const options = readBoardStatusOptions(target);
  const cards = new Map();
  for (const [id, card] of snapshotCards(readCardEntries(tasksDir), options)) cards.set(id, card);

  for (const dirName of ["worktrees", ".worktrees"]) {
    const worktreesDir = path.join(target, dirName);
    if (!fs.existsSync(worktreesDir)) continue;
    for (const name of fs.readdirSync(worktreesDir)) {
      if (isArtifactName(name)) continue;
      const file = path.join(worktreesDir, name, ".kanban", "tasks", `${name}.md`);
      if (!fs.existsSync(file)) continue;
      let entry = null;
      try {
        entry = snapshotCards([[`${name}.md`, fs.readFileSync(file, "utf8")]], options).values().next().value ?? null;
      } catch {
        entry = null;
      }
      if (!entry) continue;
      entry.source = "worktree";
      const existing = cards.get(entry.id);
      if (!existing || isNewer(entry, existing)) cards.set(entry.id, entry);
    }
  }
  return [...cards.values()].sort((left, right) => String(left.id).localeCompare(String(right.id)));
}
