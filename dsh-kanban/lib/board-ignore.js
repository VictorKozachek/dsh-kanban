/**
 * Игнор артефактов и дубли карточек (ТЗ §5.6, карточка #097).
 *
 * Один список исключений на весь набор: обход досок (сторож, `bin/board-children.sh`),
 * чтение карточек (доска в GUI, `board-service`, `children`, `board-status`,
 * `doctor`), синк и валидатор считают артефактными клонами одни и те же каталоги:
 *
 *   `.build`, `.worktrees`, `worktrees`, `target`, `.review-*`, `.dsh`,
 *   `.cache`, `node_modules`, `.git` — и всё, что внутри них
 *
 * Смысл: `.build/review/...`, копия доски в `target/` или `tmp/`-клоне — не
 * доска и не карточка, даже если внутри лежит `.kanban/tasks`. Иначе клоны
 * дают «чужие» доски и дубли карточек (бриф 001 п.6).
 *
 * `worktrees/` и `.worktrees/` исключаются только из **поиска досок**: карточки
 * открытых задач из них читать нужно (это законные рабочие деревья). Поэтому у
 * проверок два режима: `isIgnoredBoardPath` (доски) и `isIgnoredArtifactPath`
 * (источники карточек).
 *
 * Список конфигурируемый: `ignore` в строке плагина (абсолютные/относительные
 * глоб-шаблоны) и `ignore` в `.kanban/board.json` доски (шаблоны от её корня).
 */
import fs from "node:fs";
import path from "node:path";

import { isIgnoredPath } from "./watcher-core.js";

/** Артефактные каталоги: их содержимое не карточки и не доски никогда. */
export const ARTIFACT_SEGMENTS = [".build", "target", ".review-*", ".dsh", ".cache", "node_modules", ".git"];

/** Рабочие деревья: из поиска досок исключаются, но их карточки читаются. */
export const WORKTREE_SEGMENTS = ["worktrees", ".worktrees"];

/** Полный список по умолчанию (ТЗ §5.6): артефакты + рабочие деревья. */
export const DEFAULT_IGNORE_SEGMENTS = [...ARTIFACT_SEGMENTS, ...WORKTREE_SEGMENTS];

/** Каталоги, в которых доска не живёт, хоть в ТЗ и не перечислены. */
const EXTRA_SKIP_DIRS = new Set(["dist", "build", "templates"]);

/** Сегмент совпадает с простым шаблоном (`*` — любые символы, кроме `/`). */
export function segmentMatches(name, pattern) {
  const source = String(pattern)
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${source}$`).test(String(name));
}

/** Имя каталога — артефакт (`.build`, `target`, `.review-1`, `node_modules`, …). */
export function isArtifactName(name) {
  return ARTIFACT_SEGMENTS.some((pattern) => segmentMatches(String(name), pattern));
}

/** Имя каталога — рабочее дерево задачи (`worktrees`, `.worktrees`). */
export function isWorktreeName(name) {
  return WORKTREE_SEGMENTS.some((pattern) => segmentMatches(String(name), pattern));
}

/**
 * Абсолютные шаблоны игнора по умолчанию для корня доски/проекта.
 *
 * `**` перед сегментом — чтобы каталог исключался на любой глубине, а не только
 * в корне.
 *
 * @param root - корень доски/проекта.
 * @param options - `{ worktrees }`: включать ли `worktrees`/`.worktrees`.
 * @returns Список абсолютных глоб-шаблонов (их понимает `isIgnoredPath`).
 */
export function defaultIgnorePatterns(root, { worktrees = true } = {}) {
  const base = path.resolve(String(root ?? "."));
  const segments = worktrees ? DEFAULT_IGNORE_SEGMENTS : ARTIFACT_SEGMENTS;
  return segments.map((segment) => path.join(base, "**", segment));
}

/** `ignore` из `.kanban/board.json` доски (шаблоны от её корня). */
export function readBoardIgnore(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(String(root), ".kanban", "board.json"), "utf8"));
    const list = Array.isArray(parsed?.ignore) ? parsed.ignore : [];
    return list.filter((entry) => typeof entry === "string" && entry.trim() !== "");
  } catch {
    return [];
  }
}

/** Шаблоны пользователя (относительные — от корня, абсолютные — как есть) → абсолютные. */
function absolutePatterns(root, extra) {
  const base = path.resolve(String(root ?? "."));
  return (extra ?? [])
    .map((entry) => String(entry ?? "").trim())
    .filter(Boolean)
    .map((entry) => (path.isAbsolute(entry) ? entry : path.join(base, entry)));
}

/**
 * Путь — артефакт/клон? Рабочие деревья (`worktrees/*`) НЕ считаются артефактом:
 * из них читаются карточки открытых задач.
 *
 * @param target - проверяемый путь (доска, каталог карточек, файл внутри).
 * @param root - корень доски/проекта.
 * @param extra - дополнительные шаблоны (обычно `ignore` из board.json).
 */
export function isIgnoredArtifactPath(target, root, extra = []) {
  const patterns = [...defaultIgnorePatterns(root, { worktrees: false }), ...absolutePatterns(root, extra)];
  return isIgnoredPath(target, patterns);
}

/**
 * Путь — не доска? Артефакты и рабочие деревья: `discoverBoards` и обходы
 * детей не должны считать их самостоятельными досками.
 */
export function isIgnoredBoardPath(target, root, extra = []) {
  const patterns = [...defaultIgnorePatterns(root, { worktrees: true }), ...absolutePatterns(root, extra)];
  return isIgnoredPath(target, patterns);
}

/** git-worktree задачи — не самостоятельная доска (у worktree `.git` — файл). */
function isGitWorktree(dir) {
  try {
    const meta = path.join(dir, ".git");
    if (!fs.statSync(meta).isFile()) return false;
    return /gitdir:\s*.*worktrees\//i.test(fs.readFileSync(meta, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Найти все доски под корнем: каталоги, где есть `.kanban/tasks`.
 *
 * Единый обход для сторожа (`lib/index.js`) и проверок: артефактные клоны
 * (`.build`, `target`, `.review-*`, `.dsh`, `.cache`, `node_modules`, `.git`),
 * рабочие деревья, скрытые каталоги и git-worktrees досками не считаются.
 *
 * @param root - корень обхода (`config.roots`).
 * @param maxDepth - глубина обхода (компонент обычно на 2–4 уровня ниже корня).
 * @param ignore - дополнительные шаблоны (из строки плагина; абсолютные/относительные).
 * @returns Абсолютные пути каталогов с досками.
 */
export function discoverBoards(root, maxDepth = 6, ignore = []) {
  const found = [];
  const base = path.resolve(String(root));
  // `ignore` из board.json самого корня обхода плюс переданные плагином.
  const extra = [...readBoardIgnore(base), ...(ignore ?? [])];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    if (dir !== base && isIgnoredBoardPath(dir, base, extra)) return;
    if (isGitWorktree(dir)) return;
    try {
      if (fs.statSync(path.join(dir, ".kanban", "tasks")).isDirectory()) found.push(dir);
      // Не останавливаемся: у корня проекта тоже есть доска, а компоненты
      // лежат ниже и каждому нужен свой сторож.
    } catch {
      /* нет доски — просто идём глубже */
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      // Скрытые каталоги досками не считаем (`.git`, `.idea`, `.review-*`, …).
      if (entry.name.startsWith(".")) continue;
      if (EXTRA_SKIP_DIRS.has(entry.name)) continue;
      if (isArtifactName(entry.name) || isWorktreeName(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(base, 0);
  return found;
}

/** Поле front matter из текста карточки (плоское `key: value`). */
function frontMatterId(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ""));
  if (!match) return "";
  for (const line of match[1].split(/\r?\n/)) {
    const found = /^id:\s*(.+?)\s*$/.exec(line);
    if (!found) continue;
    let value = found[1].trim();
    if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') value = value.slice(1, -1);
    return value.trim();
  }
  return "";
}

/**
 * Дубли карточек: один `id` у двух файлов в `.kanban/tasks` доски (`duplicate_card`).
 *
 * Копии в рабочих деревьях и артефактных клонах дублями НЕ считаются: это
 * эхо основной ветки и мусор, а не две задачи. Дубли ловятся только внутри
 * одного каталога карточек — по `id` из front matter, иначе по имени файла.
 *
 * @param root - корень доски.
 * @returns `{ ok, duplicates: [{ id, files: [...] }], checked }`.
 */
export function findDuplicateCards(root) {
  const tasksDir = path.join(String(root), ".kanban", "tasks");
  let names = [];
  try {
    names = fs.readdirSync(tasksDir).filter((name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md");
  } catch {
    return { ok: true, duplicates: [], checked: 0 };
  }
  const byId = new Map();
  for (const name of names.sort()) {
    let id = name.replace(/\.md$/, "");
    try {
      id = frontMatterId(fs.readFileSync(path.join(tasksDir, name), "utf8")) || id;
    } catch {
      /* файл исчез — остаётся имя */
    }
    const key = String(id);
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(`.kanban/tasks/${name}`);
  }
  const duplicates = [...byId.entries()]
    .filter(([, files]) => files.length > 1)
    .map(([id, files]) => ({ id, files: files.sort() }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return { ok: duplicates.length === 0, duplicates, checked: names.length };
}
