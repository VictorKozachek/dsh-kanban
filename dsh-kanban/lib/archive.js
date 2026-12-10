/**
 * Архив карточек (ТЗ §5.5, карточка #096): `dropped` → `.kanban/archive/`.
 *
 * Карточки не удаляются физически: снятая задача переезжает в архив с причиной
 * (`archive_reason`), временем (`archived`) и ссылкой на замену (`replaced_by`)
 * или исходное имя (`renamed_from`). Файл остаётся в git — история не теряется.
 *
 * Модуль общий для CLI (`bin/task-archive.mjs`) и валидатора (`bin/doctor.mjs`):
 * здесь и раскладка архива, и сборка архивной карточки, и проверки «что удалили
 * без архива» / «у архивной записи нет причины».
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Каталог архива в доске. Файлы отслеживаются git — это история, не мусор. */
export const ARCHIVE_DIR = ".kanban/archive";

/** Каталог карточек: источник истины доски. */
export const TASKS_DIR = ".kanban/tasks";

/** Относительный путь архивной карточки. */
export function archiveRelative(id) {
  return `${ARCHIVE_DIR}/${String(id)}.md`;
}

/** YAML-значение в кавычках, если без них строка сломает разбор. */
export function yamlValue(value) {
  const text = String(value ?? "");
  if (text === "") return '""';
  if (/^[^\s"'#:][^"'\n]*$/.test(text)) return text;
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Записать/заменить поле front matter, не трогая остальной файл.
 *
 * @param text - содержимое карточки.
 * @param key - имя поля.
 * @param value - уже готовое к записи значение (обычно после `yamlValue`).
 * @returns Новый текст карточки.
 */
export function setFrontMatterField(text, key, value) {
  const lines = String(text ?? "").split("\n");
  if (lines[0]?.trim() !== "---") return String(text ?? "");
  let closed = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") {
      closed = index;
      break;
    }
  }
  if (closed < 0) return String(text ?? "");
  const entry = `${key}: ${value}`;
  for (let index = 1; index < closed; index += 1) {
    if (new RegExp(`^${key}:`).test(lines[index])) {
      lines[index] = entry;
      return lines.join("\n");
    }
  }
  lines.splice(closed, 0, entry);
  return lines.join("\n");
}

/**
 * Собрать архивную карточку: статус `dropped`, время архивации, причина,
 * ссылка на замену/исходное имя и запись в теле (как комментарий роли).
 *
 * @param text - исходная карточка.
 * @param options - `{ at, reason, replacedBy, renamedFrom }`.
 * @returns Текст карточки для `.kanban/archive/<id>.md`.
 */
export function buildArchivedText(text, { at, reason, replacedBy = "", renamedFrom = "" } = {}) {
  const stamp = String(at ?? new Date().toISOString());
  let result = String(text ?? "");
  result = setFrontMatterField(result, "status", "dropped");
  result = setFrontMatterField(result, "archived", stamp);
  result = setFrontMatterField(result, "archive_reason", yamlValue(reason));
  if (String(replacedBy).trim() !== "") result = setFrontMatterField(result, "replaced_by", yamlValue(replacedBy));
  if (String(renamedFrom).trim() !== "") result = setFrontMatterField(result, "renamed_from", yamlValue(renamedFrom));
  const tail = `\n- ${stamp} [dropped]\n  Архив: ${String(reason ?? "").trim()}${String(replacedBy).trim() !== "" ? ` (заменена на #${replacedBy})` : ""}${String(renamedFrom).trim() !== "" ? ` (переименована из #${renamedFrom})` : ""}\n`;
  const body = result.endsWith("\n") ? result : result + "\n";
  return body + tail;
}

/** Прочитать карточку по относительному пути; `null` — файла нет. */
export function readCardFile(root, relative) {
  try {
    return fs.readFileSync(path.join(String(root), relative), "utf8");
  } catch {
    return null;
  }
}

/** Id карточек, лежащих в `.kanban/archive/`. */
export function archivedIds(root) {
  const dir = path.join(String(root), ARCHIVE_DIR);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md")
    .map((name) => name.replace(/\.md$/, ""))
    .sort();
}

/** Разобрать поля front matter карточки (плоские `key: value`). */
export function frontMatter(text) {
  const data = {};
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ""));
  if (!match) return data;
  for (const line of match[1].split(/\r?\n/)) {
    const cut = line.indexOf(":");
    if (cut <= 0) continue;
    const key = line.slice(0, cut).trim();
    let value = line.slice(cut + 1).trim();
    if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    data[key] = value;
  }
  return data;
}

/** Разбор архивных записей: id → `{ reason, replacedBy, renamedFrom, at, status, tracked }`. */
export function archiveEntries(root) {
  const entries = [];
  for (const id of archivedIds(root)) {
    const relative = archiveRelative(id);
    const text = readCardFile(root, relative);
    if (text === null) continue;
    const data = frontMatter(text);
    entries.push({
      id,
      file: relative,
      status: String(data.status ?? ""),
      reason: String(data.archive_reason ?? ""),
      replacedBy: String(data.replaced_by ?? ""),
      renamedFrom: String(data.renamed_from ?? ""),
      at: String(data.archived ?? ""),
      tracked: isTracked(root, relative),
    });
  }
  return entries;
}

/** Файл отслеживается git? (false — вне репозитория или untracked). */
export function isTracked(root, relative) {
  try {
    const result = spawnSync("git", ["-C", String(root), "ls-files", "--error-unmatch", "--", String(relative)], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** id карточек, которые git видит в HEAD (`null` — не git-репозиторий/нет HEAD). */
export function trackedTaskIds(root) {
  try {
    const result = spawnSync("git", ["-C", String(root), "ls-tree", "-r", "--name-only", "HEAD", "--", TASKS_DIR], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0) return null;
    return String(result.stdout ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.endsWith(".md"))
      .map((line) => path.basename(line, ".md"))
      .filter((id) => id !== "README");
  } catch {
    return null;
  }
}

/** id карточек, реально лежащих в `.kanban/tasks/`. */
export function presentTaskIds(root) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(String(root), TASKS_DIR));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md")
    .map((name) => name.replace(/\.md$/, ""))
    .sort();
}

/**
 * Проверить архив против git-истории (валидатор, ТЗ §5.5).
 *
 * Правила:
 *   - карточка, которая была в HEAD, но пропала с диска, обязана быть в архиве
 *     (`deleted` — физическое удаление без архива: fail);
 *   - у архивной записи должна быть причина и статус `dropped` (`noReason`);
 *   - архивный файл должен быть в git, иначе истории не останется (`untracked`).
 *
 * @returns `{ ok, deleted, noReason, untracked, archived, tasksKnown }`.
 */
export function validateArchive(root) {
  const present = new Set(presentTaskIds(root));
  const archived = new Set(archivedIds(root));
  const tracked = trackedTaskIds(root);
  const tasksKnown = tracked !== null;
  const deleted = [];
  if (tasksKnown) {
    for (const id of tracked) if (!present.has(id) && !archived.has(id)) deleted.push(id);
  }
  const entries = archiveEntries(root);
  const noReason = entries.filter((entry) => entry.reason.trim() === "" || entry.status !== "dropped").map((entry) => entry.id);
  const untracked = entries.filter((entry) => !entry.tracked).map((entry) => entry.id);
  return {
    ok: deleted.length === 0 && noReason.length === 0,
    deleted: deleted.sort(),
    noReason: noReason.sort(),
    untracked: untracked.sort(),
    archived: [...archived].sort(),
    tasksKnown,
  };
}
