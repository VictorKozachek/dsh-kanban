/**
 * Журнал событий доски (ТЗ §5.7, карточка #101): «кто/что/когда».
 *
 * Файлы — `.kanban/.events/<YYYY-MM-DD>.jsonl` (UTC-сутки), по строке на
 * событие. Журнал дописывается (append-only), читается без записи. Служебный:
 * лежит рядом с остальными файлами состояния и в git не едет.
 *
 * События:
 *   - `card.created`, `card.status_changed`, `card.assigned`, `card.merged`,
 *     `card.archived` — пишут `bin/task-new.sh`, `bin/task-move.sh`,
 *     `bin/task-archive.mjs`; move = `card.status_changed`; `card.merged` несёт
 *     `tracker`/`trackerMissing` — хук для внешнего YouTrack-инструмента;
 *   - `deliver.*` — сторож (`deliver.delivered`, `deliver.busy`,
 *     `deliver.queued`, `deliver.permanent_failed`, `deliver.stale`);
 *   - `lock.*` — `bin/board-lock.mjs` (`lock.acquired`, `lock.released`,
 *     `lock.taken_over`, `lock.busy`).
 *
 * События пишутся в корень **доски**: из рабочего дерева (`worktrees/<id>`)
 * они едут в `.kanban/.events` основного чекаута — чтобы журнал пережил
 * удаление дерева и был виден внешнему читателю доски.
 */
import fs from "node:fs";
import path from "node:path";

/** Каталог журнала относительно корня доски. */
export const EVENTS_DIR = ".events";

/** День (UTC) для имени файла: `2026-12-29`. */
export function dayStamp(at = Date.now()) {
  const time = typeof at === "number" ? at : Date.parse(String(at));
  const date = new Date(Number.isFinite(time) ? time : Date.now());
  return date.toISOString().slice(0, 10);
}

/**
 * Корень доски для журнала: из рабочего дерева задач — основной чекаут.
 * `.git` в рабочем дереве — файл, а каталог — `<доска>/worktrees/<id>` (или
 * `.worktrees/<id>`), поэтому поднимаемся на два уровня.
 */
export function boardEventsRoot(root) {
  const dir = path.resolve(String(root));
  try {
    const git = fs.statSync(path.join(dir, ".git"));
    if (git.isFile()) {
      const parent = path.dirname(dir);
      const base = path.basename(parent);
      if (base === "worktrees" || base === ".worktrees") return path.dirname(parent);
    }
  } catch {
    /* не git/нет .git — считаем каталог корнем доски */
  }
  return dir;
}

/** Каталог журнала доски. */
export function eventsDir(root) {
  return path.join(boardEventsRoot(root), ".kanban", EVENTS_DIR);
}

/** Файл событий за сутки (UTC) от `at`. */
export function eventFile(root, at = Date.now()) {
  return path.join(eventsDir(root), `${dayStamp(at)}.jsonl`);
}

/** Файлы журнала по возрастанию даты. */
export function listEventFiles(root) {
  try {
    return fs
      .readdirSync(eventsDir(root))
      .filter((name) => name.endsWith(".jsonl"))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Дописать событие. Обязательные поля (`at`, `type`, `board`) ставятся здесь,
 * остальные переносятся как есть (пустые значения не пишем).
 *
 * @param root - корень доски (или рабочего дерева).
 * @param event - `{ type, card, ... }`.
 * @param options - `{ now }`.
 * @returns записанное событие.
 */
export function appendEvent(root, event, { now = Date.now() } = {}) {
  const type = String(event?.type ?? "");
  if (type === "") throw new Error("event.type обязателен");
  const at = typeof now === "number" ? new Date(now).toISOString() : new Date(String(now)).toISOString();
  const board = boardEventsRoot(root);
  const record = { at, type, board };
  for (const [key, value] of Object.entries(event ?? {})) {
    if (key === "at" || key === "type" || key === "board") continue;
    if (value === undefined || value === null || value === "") continue;
    record[key] = value;
  }
  const file = eventFile(board, at);
  fs.mkdirSync(eventsDir(board), { recursive: true });
  // O_APPEND: строка события — одна запись, параллельные писатели не рвут строки.
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
  return record;
}

/**
 * Прочитать события (только чтение): последние `limit` в хронологическом
 * порядке. Фильтры: `type` (точный), `card`, `since` (ISO, включительно).
 */
export function readEvents(root, { limit = 200, type = "", card = "", since = "" } = {}) {
  const events = [];
  let sinceMs = since ? Date.parse(String(since)) : NaN;
  if (!Number.isFinite(sinceMs)) sinceMs = -Infinity;
  for (const name of listEventFiles(root)) {
    let text;
    try {
      text = fs.readFileSync(path.join(eventsDir(root), name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // битая строка журнала не роняет чтение
      }
      if (!record || typeof record !== "object") continue;
      if (type !== "" && record.type !== type) continue;
      if (card !== "" && String(record.card ?? "") !== String(card)) continue;
      if (Date.parse(String(record.at ?? "")) < sinceMs) continue;
      events.push(record);
    }
  }
  const count = Math.max(0, Math.floor(Number(limit) || 0));
  return count > 0 ? events.slice(-count) : [];
}

/** Последнее событие журнала (или `null`) — для метрик/статуса. */
export function lastEvent(root) {
  const files = listEventFiles(root);
  if (files.length === 0) return null;
  const file = path.join(eventsDir(root), files[files.length - 1]);
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "");
    if (lines.length === 0) return null;
    const record = JSON.parse(lines[lines.length - 1]);
    return record && typeof record === "object" ? record : null;
  } catch {
    return null;
  }
}
