/**
 * BOARD.md и внешний генератор: `tools/kanban_sync.py` (ТЗ §5.3, решение
 * владельца 03.12, карточка #100).
 *
 * Плагин BOARD **не генерирует** — источник правды `aif-project/tools/kanban_sync.py`.
 * Его работа здесь:
 *   - найти внешний инструмент (путь из конфига/`KANBAN_BOARD_SYNC` или типовое
 *     место `tools/kanban_sync.*` в корне доски);
 *   - пересобрать BOARD после move (`--all`) и проверить расхождения
 *     (`--all --check`);
 *   - сохранить снапшот BOARD (`.kanban/.sync/board-snapshot.json`, каталог уже
 *     в `.gitignore`) и показать дифф: так видно, что BOARD затёрли руками;
 *   - предупредить о потере заголовка/владельцев (сигнатуры «BOARD — .»).
 *
 * Модуль чистый от cordis-контекста: его зовут и host-служба кнопки, и CLI
 * `bin/board-refresh.sh`, и `bin/doctor.sh`, и `bin/task-move.sh`.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { snapshotCards } from "./watcher-core.js";

/** Имя отчёта в корне доски: единственный файл, который пишет внешний sync. */
export const BOARD_FILE = "BOARD.md";

/** Служебный каталог доски: снапшоты BOARD в `.gitignore` (`.kanban/.sync/`). */
export const SNAPSHOT_RELATIVE = ".kanban/.sync/board-snapshot.json";

/** Сколько записей истории снапшотов храним для «что было до затирания». */
export const HISTORY_LIMIT = 5;

/** Типовые места внешнего генератора относительно корня доски. */
export const TOOL_CANDIDATES = ["tools/kanban_sync.py", ".kanban/tools/kanban_sync.py", "tools/kanban_sync.mjs"];

/** Дефолтный таймаут внешнего инструмента: BOARD на больших досках не мгновенный. */
export const DEFAULT_TIMEOUT_MS = 60000;

/** Сколько байт BOARD храним в снапшоте: хватает на дифф, без раздувания. */
const MAX_SNAPSHOT_BYTES = 512 * 1024;

/**
 * Чем запускать внешний инструмент.
 *
 * @returns `{ command, prefixArgs }`: `python3`/`node`/`bash` либо сам файл с
 *   shebang (`.sh` запускаем через `bash`, чтобы не зависеть от бита).
 */
export function interpreterFor(file) {
  const name = String(file).toLowerCase();
  if (name.endsWith(".py")) return { command: "python3", prefixArgs: [] };
  if (name.endsWith(".mjs") || name.endsWith(".js")) return { command: process.execPath, prefixArgs: [] };
  if (name.endsWith(".sh")) return { command: "bash", prefixArgs: [] };
  return { command: file, prefixArgs: [] };
}

/**
 * Найти внешний `kanban_sync`.
 *
 * Порядок: явный путь (аргумент/`config.boardSync`/`KANBAN_BOARD_SYNC`) главнее
 * типовых мест. Явный, но несуществующий путь — это ошибка конфига: возвращаем
 * его как `missing`, чтобы вызывающий сказал об этом вслух, а не делал вид, что
 * BOARD синхронизирован.
 *
 * @param options - `{ root, config, env }`.
 * @returns `{ path, command, prefixArgs, source }` | `{ missing: string }` | `null`.
 */
export function findBoardSyncTool({ root, config = {}, env = process.env } = {}) {
  const rootDir = path.resolve(String(root ?? "."));
  const configured = config?.boardSync ?? config?.board_sync ?? env?.KANBAN_BOARD_SYNC ?? "";
  const explicit = typeof configured === "string" ? configured.trim() : "";
  if (explicit !== "") {
    const resolved = path.isAbsolute(explicit) ? explicit : path.resolve(rootDir, explicit);
    if (!fs.existsSync(resolved)) return { missing: resolved };
    return { ...interpreterFor(resolved), path: resolved, source: "config" };
  }
  for (const candidate of TOOL_CANDIDATES) {
    const resolved = path.join(rootDir, candidate);
    if (!fs.existsSync(resolved)) continue;
    return { ...interpreterFor(resolved), path: resolved, source: "auto" };
  }
  return null;
}

/** Аргументы внешнего инструмента: `--all` для пересборки, `--all --check` для сверки. */
export function boardSyncArgs(mode, root) {
  const dir = String(root ?? "");
  if (mode === "check") return ["--all", "--check", "--dir", dir];
  return ["--all", "--dir", dir];
}

/** Читаемая команда для сообщений/снапшота (без шелла, но с путём). */
export function describeCommand(tool, args) {
  if (!tool) return "";
  const parts = [path.basename(tool.command), ...(tool.prefixArgs ?? []), tool.path, ...(args ?? [])];
  return parts.join(" ");
}

/**
 * Запустить внешний sync.
 *
 * @param options - `{ root, tool, mode, timeoutMs, signal, env }`.
 * @returns `Promise<{ ok, code, stdout, stderr, timedOut, mode, command }>`:
 *   `ok` — инструмент отработал с кодом 0 (у `--check` это «расхождений нет»).
 */
export function runBoardSync({ root, tool, mode = "refresh", timeoutMs = DEFAULT_TIMEOUT_MS, signal, env = process.env } = {}) {
  if (!tool || tool.missing) {
    return Promise.resolve({ ok: false, code: null, stdout: "", stderr: "", timedOut: false, mode, command: "" });
  }
  const args = boardSyncArgs(mode, root);
  const command = describeCommand(tool, args);
  return new Promise((resolve) => {
    execFile(
      tool.command,
      [...(tool.prefixArgs ?? []), tool.path, ...args],
      {
        cwd: String(root),
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        signal,
        // Предсказуемая локаль: BOARD на кириллице обязан писаться в UTF-8,
        // а python без этого в C-локали падает на первом же print.
        env: { ...env, LC_ALL: "C.UTF-8", LANG: "C.UTF-8", PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
        const timedOut = Boolean(error && (error.killed || error.signal === "SIGTERM")) && code !== 0;
        resolve({
          ok: !error,
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut,
          mode,
          command,
        });
      },
    );
  });
}

/** Текст BOARD.md или `null`, если файла нет. */
export function readBoard(root) {
  try {
    return fs.readFileSync(path.join(String(root), BOARD_FILE), "utf8");
  } catch {
    return null;
  }
}

function hashOf(text) {
  return "sha256:" + createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function lineCount(text) {
  return String(text ?? "").split("\n").length;
}

/** Путь снапшота доски. */
export function snapshotPath(root) {
  return path.join(String(root), SNAPSHOT_RELATIVE);
}

/** Прочитать снапшот BOARD (нет/битый — `null`). */
export function readSnapshot(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(snapshotPath(root), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Записать снапшот BOARD после успешной пересборки.
 *
 * Храним текст целиком (для строчного диффа), хеш и короткую историю: по ней
 * видно, что BOARD меняли между пересборками.
 *
 * @returns Запись снапшота.
 */
export function writeSnapshot(root, { text, tool, command, mode = "refresh", at = new Date().toISOString() } = {}) {
  const board = String(text ?? "");
  const previous = readSnapshot(root);
  const entry = {
    version: 1,
    board: BOARD_FILE,
    at,
    tool: tool?.path ?? "",
    command: String(command ?? ""),
    mode,
    hash: hashOf(board),
    size: Buffer.byteLength(board, "utf8"),
    lines: lineCount(board),
    text: board.length > MAX_SNAPSHOT_BYTES ? board.slice(0, MAX_SNAPSHOT_BYTES) : board,
    truncated: board.length > MAX_SNAPSHOT_BYTES,
  };
  const history = Array.isArray(previous?.history) ? previous.history.slice(-(HISTORY_LIMIT - 1)) : [];
  const next = {
    ...entry,
    history: [...history, { at: entry.at, hash: entry.hash, size: entry.size, lines: entry.lines }],
  };
  const file = snapshotPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
  return next;
}

/** Построчный дифф: сколько строк снапшота пропало и сколько появилось. */
function lineDiff(before, after) {
  const count = (lines) => {
    const map = new Map();
    for (const line of lines) map.set(line, (map.get(line) ?? 0) + 1);
    return map;
  };
  const left = count(String(before ?? "").split("\n"));
  const right = count(String(after ?? "").split("\n"));
  let removed = 0;
  let added = 0;
  for (const [line, n] of left) removed += Math.max(0, n - (right.get(line) ?? 0));
  for (const [line, n] of right) added += Math.max(0, n - (left.get(line) ?? 0));
  return { removed, added };
}

/**
 * Дифф текущего BOARD против снапшота — детект затирания.
 *
 * `wiped` — файл пропал, потерял больше половины строк или внезапно превратился
 * в огрызок: именно так выглядело затирание «board: …» из брифа.
 *
 * @returns `{ available, present, changed, wiped, removed, added, size, sizeBefore, ... }`.
 */
export function boardDiff(root, { text = undefined } = {}) {
  const snapshot = readSnapshot(root);
  if (!snapshot) return { available: false, present: Boolean(readBoard(root)) };
  const current = text === undefined ? readBoard(root) : text;
  const base = {
    available: true,
    snapshotAt: snapshot.at ?? "",
    snapshotHash: snapshot.hash ?? "",
    snapshotSize: Number(snapshot.size ?? 0),
    snapshotLines: Number(snapshot.lines ?? 0),
  };
  if (current === null) {
    return { ...base, present: false, changed: true, wiped: true, removed: base.snapshotLines, added: 0, size: 0 };
  }
  const hash = hashOf(current);
  const size = Buffer.byteLength(current, "utf8");
  const lines = lineCount(current);
  const { removed, added } = lineDiff(snapshot.text ?? "", current);
  const changed = hash !== base.snapshotHash;
  const shrunk = base.snapshotSize > 0 && size < base.snapshotSize * 0.5;
  const lost = base.snapshotLines > 0 && lines < base.snapshotLines * 0.5;
  const wiped = shrunk || lost || (removed > 0 && added === 0 && removed >= Math.max(3, base.snapshotLines));
  return { ...base, present: true, changed, wiped, removed, added, size, lines, hash, currentHash: hash };
}

/**
 * Метаданные BOARD из карточек: заголовок и владельцы (ТЗ §5.3).
 *
 * Чужой BOARD руками не правим, поэтому проверяем лишь то, что видно без знания
 * его формата: сигнатуру потерянного заголовка «BOARD — .» и присутствие
 * владельцев/лидов карточек. Отсутствие владельца — предупреждение (BOARD может
 * печатать его в сокращённом виде), потерянный заголовок — ошибка.
 *
 * @returns `{ titleLost, emptyTitle, ownersMissing, ownersChecked }`.
 */
export function boardMetadata(root, { text = undefined } = {}) {
  const board = text === undefined ? readBoard(root) : text;
  if (board === null) return { present: false, titleLost: false, emptyTitle: false, ownersMissing: [], ownersChecked: 0 };
  const lines = String(board).split("\n");
  const first = lines.find((line) => line.trim() !== "") ?? "";
  // Сигнатура дефекта из брифа: «BOARD — .» (или «# BOARD — .»).
  const titleLost = /^#{0,6}\s*BOARD\s*[—–-]\s*\.?\s*$/.test(first.trim());
  const emptyTitle = titleLost;

  const tasksDir = path.join(String(root), ".kanban", "tasks");
  let entries = [];
  try {
    entries = fs
      .readdirSync(tasksDir)
      .filter((name) => name.endsWith(".md") && name !== "README.md")
      .map((name) => [name, fs.readFileSync(path.join(tasksDir, name), "utf8")]);
  } catch {
    entries = [];
  }
  const cards = [...snapshotCards(entries).values()].filter((card) => !card.statusError);
  const owners = new Set();
  for (const card of cards) {
    const owner = String(card.owner ?? "").trim();
    if (owner !== "" && owner !== "—") owners.add(owner);
  }
  // `lead` не входит в поля сторожа, но карточки его используют: читаем из
  // front matter напрямую, чтобы не менять контракт `parseCard`.
  for (const [, text] of entries) {
    const lead = /^(?:lead|лид)\s*:\s*"?([^"\n]+?)"?\s*$/im.exec(String(text))?.[1]?.trim() ?? "";
    if (lead !== "" && lead !== "—" && lead !== '""') owners.add(lead);
  }
  const ownersMissing = [...owners].filter((owner) => !String(board).includes(owner));
  return { present: true, titleLost, emptyTitle, ownersMissing, ownersChecked: owners.size };
}

/**
 * Пересобрать BOARD внешним инструментом и сверить результат (кнопка/CLI/doctor).
 *
 * @param options - `{ root, config, env, mode, timeoutMs, signal, writeSnapshot: boolean }`.
 * @returns `Promise<{ ok, mode, tool, command, code, stdout, stderr, timedOut, diff, metadata, message }>`.
 */
export async function syncBoard({
  root,
  config = {},
  env = process.env,
  mode = "refresh",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  writeSnapshot: keepSnapshot = true,
} = {}) {
  const boardRoot = path.resolve(String(root ?? "."));
  const tool = findBoardSyncTool({ root: boardRoot, config, env });
  if (!tool) {
    return {
      ok: true,
      mode,
      tool: null,
      command: "",
      code: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      diff: boardDiff(boardRoot),
      metadata: boardMetadata(boardRoot),
      message: "внешний kanban_sync не найден: BOARD не ведётся этим проектом",
    };
  }
  if (tool.missing) {
    return {
      ok: false,
      mode,
      tool: null,
      command: "",
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      diff: boardDiff(boardRoot),
      metadata: boardMetadata(boardRoot),
      message: `внешний kanban_sync не найден по указанному пути: ${tool.missing}`,
    };
  }

  const run = await runBoardSync({ root: boardRoot, tool, mode, timeoutMs, signal, env });
  let snapshot = null;
  if (mode === "refresh" && run.ok) {
    const text = readBoard(boardRoot);
    if (text !== null && keepSnapshot) {
      try {
        snapshot = writeSnapshot(boardRoot, { text, tool, command: run.command, mode });
      } catch {
        /* снапшот — вспомогательная вещь; без него жить можно */
      }
    }
  }
  const text = readBoard(boardRoot);
  const diff = boardDiff(boardRoot, { text });
  const metadata = boardMetadata(boardRoot, { text });
  const parts = [];
  if (mode === "check") {
    parts.push(run.ok ? "BOARD сверен: расхождений нет" : "BOARD расходится с карточками");
  } else {
    parts.push(run.ok ? "BOARD пересобран" : "BOARD не пересобран");
  }
  if (run.timedOut) parts.push(`таймаут ${Math.round(timeoutMs / 1000)} с`);
  if (!run.ok) {
    const detail = firstLines(run.stderr || run.stdout);
    if (detail !== "") parts.push(detail);
  }
  if (metadata.titleLost) parts.push("потерян заголовок BOARD («BOARD — .»)");
  if (metadata.ownersMissing.length > 0 && run.ok) {
    parts.push(`владельцы не попали в BOARD: ${metadata.ownersMissing.slice(0, 3).join(", ")}`);
  }
  if (diff.available && diff.changed) {
    parts.push(`снапшот расходится: −${diff.removed} / +${diff.added} строк${diff.wiped ? " (BOARD затёрт)" : ""}`);
  }
  const ok = run.ok && !metadata.titleLost && !(diff.available && diff.wiped);
  return {
    ok,
    mode,
    tool: { path: tool.path, source: tool.source },
    command: run.command,
    code: run.code,
    stdout: run.stdout,
    stderr: run.stderr,
    timedOut: run.timedOut,
    diff,
    metadata,
    snapshot: snapshot ? { at: snapshot.at, hash: snapshot.hash, size: snapshot.size } : null,
    message: parts.filter(Boolean).join("; "),
  };
}

function firstLines(text) {
  return String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(" ")
    .slice(0, 300);
}
