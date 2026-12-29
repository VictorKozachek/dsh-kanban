#!/usr/bin/env node
/**
 * Архив карточки (ТЗ §5.5, #096): `dropped` → `.kanban/archive/` с причиной.
 *
 *   bin/task-archive.sh 042 --reason "дубль #041"                  # снять в архив
 *   bin/task-archive.sh 042 --reason "переименована" --renamed-from 017
 *   bin/task-archive.sh 042 --reason "заменена" --replaced-by 043
 *   bin/task-archive.sh 042 --reason "..." --no-commit            # без коммита
 *   bin/task-archive.sh 042 --reason "..." --root DIR             # доска проекта
 *
 * Карточка не удаляется молча: файл переезжает в `.kanban/archive/<id>.md`,
 * получает `archived`/`archive_reason`/`replaced_by` (или `renamed_from`), и всё
 * это уезжает в git одним коммитом (карточка + архивная запись + пересобранный
 * BOARD, если внешний генератор есть). Валидатор физического удаления —
 * `bin/doctor.sh` (`.kanban/archive` против git-истории).
 *
 * Коды выхода: 0 — карточка в архиве, 1 — нет карточки/уже в архиве, 2 — аргументы,
 * 3 — доска занята другой записью (`.kanban/.lock`), 4 — git/запись не удались.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
  ARCHIVE_DIR,
  archiveRelative,
  buildArchivedText,
  frontMatter,
  isTracked,
  readCardFile,
} from "../dsh-kanban/lib/archive.js";
import { syncBoard } from "../dsh-kanban/lib/board-md.js";

// Журнал событий (#101) — необязательная зависимость: старый набор без
// `lib/events.js` должен уметь архивировать карточку, просто без события.
let appendEvent = null;
try {
  ({ appendEvent } = await import("../dsh-kanban/lib/events.js"));
} catch {
  appendEvent = null;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, "..");

let root = project;
let reason = "";
let replacedBy = "";
let renamedFrom = "";
let doCommit = true;
let doBoard = true;
let force = false;
let asJson = false;
let id = "";

const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  const next = () => {
    const value = args[index + 1];
    if (value === undefined || String(value).startsWith("-")) return "";
    index += 1;
    return value;
  };
  if (arg === "--reason") reason = next();
  else if (arg === "--replaced-by") replacedBy = next();
  else if (arg === "--renamed-from") renamedFrom = next();
  else if (arg === "--root") {
    const value = next();
    if (value === "") {
      console.error("--root требует каталог: --root DIR");
      process.exit(2);
    }
    root = path.resolve(value);
  } else if (arg === "--no-commit") doCommit = false;
  else if (arg === "--no-board") doBoard = false;
  else if (arg === "--force") force = true;
  else if (arg === "--json") asJson = true;
  else if (arg === "-h" || arg === "--help") {
    console.log("Архив карточки: dropped → .kanban/archive/ с причиной и ссылкой.");
    console.log("");
    console.log("  bin/task-archive.sh 042 --reason \"почему снята\" [--replaced-by 043] [--renamed-from 017]");
    console.log("  bin/task-archive.sh 042 --reason \"...\" --no-commit   # оставить в дереве");
    console.log("  bin/task-archive.sh 042 --reason \"...\" --root DIR    # доска другого проекта");
    console.log("");
    console.log("Карточка должна быть в статусе dropped: сначала bin/task-move.sh 042 dropped --note \"...\".");
    process.exit(0);
  } else if (arg.startsWith("-")) {
    console.error(`неизвестная опция: ${arg}`);
    process.exit(2);
  } else if (id === "") {
    id = arg.replace(/^#/, "");
  } else {
    console.error(`лишний аргумент: ${arg}`);
    process.exit(2);
  }
}

if (id === "") {
  console.error("укажите карточку: bin/task-archive.sh <id> --reason \"почему снимается\"");
  process.exit(2);
}
if (String(reason).trim() === "") {
  // Причина — суть архива: без неё запись бесполезна для истории.
  console.error("нужна причина: --reason \"почему карточка снимается\" (попала в duplicate/renamed/…)");
  process.exit(2);
}
if (!fs.existsSync(path.join(root, ".kanban"))) {
  console.error(`нет каталога доски: ${path.join(root, ".kanban")}`);
  process.exit(2);
}

const cardRelative = `.kanban/tasks/${id}.md`;
const archiveFile = archiveRelative(id);
const cardPath = path.join(root, cardRelative);
const archivePath = path.join(root, archiveFile);

if (!fs.existsSync(cardPath)) {
  if (fs.existsSync(archivePath)) {
    console.error(`карточка #${id} уже в архиве: ${archiveFile}`);
    process.exit(1);
  }
  console.error(`карточка #${id} не найдена: ${cardRelative}`);
  console.error("если её удалили руками, восстановите файл — архив заводится только из неё");
  process.exit(1);
}
if (fs.existsSync(archivePath)) {
  console.error(`архивная запись уже существует: ${archiveFile}`);
  console.error("архив не перезаписывается: история должна остаться прежней");
  process.exit(1);
}

const cardText = readCardFile(root, cardRelative) ?? "";
const data = frontMatter(cardText);
const status = String(data.status ?? "");
if (status !== "dropped" && !force) {
  console.error(`карточка #${id} в статусе «${status || "<без статуса>"}», а архив — для dropped`);
  console.error(`сначала снимите её: bin/task-move.sh ${id} dropped --note "почему снимается"`);
  console.error("осознанный обход: --force");
  process.exit(1);
}

/** Замок доски (ТЗ §5.1): архивная запись — тоже запись в `.kanban`. */
function acquireLock() {
  const locker = path.join(root, "bin", "board-lock.mjs");
  if (!fs.existsSync(locker)) return { release: () => {} };
  const result = spawnSync(
    process.execPath,
    [locker, "acquire", "--root", root, "--session", process.env.DSH_SESSION_ID ?? "", "--ttl", "120"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    console.error(String(result.stderr ?? "").trim() || "board_locked: доска занята другой записью");
    process.exit(3);
  }
  const token = String(result.stdout ?? "").trim();
  return {
    release: () => {
      if (token === "") return;
      spawnSync(process.execPath, [locker, "release", "--root", root, "--token", token], { encoding: "utf8" });
    },
  };
}

/** `git -C root <args>` без шелла; возвращает `{ ok, code, stdout, stderr }`. */
function git(...gitArgs) {
  const result = spawnSync("git", ["-C", root, ...gitArgs], { encoding: "utf8", windowsHide: true });
  return {
    ok: result.status === 0,
    code: result.status ?? 1,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

const inGit = git("rev-parse", "--show-toplevel").ok;
const cardTracked = inGit && isTracked(root, cardRelative);

const lock = acquireLock();
let boardInfo = null;
try {
  fs.mkdirSync(path.join(root, ARCHIVE_DIR), { recursive: true });
  const archivedText = buildArchivedText(cardText, {
    at: new Date().toISOString(),
    reason: String(reason).trim(),
    replacedBy: String(replacedBy).trim(),
    renamedFrom: String(renamedFrom).trim(),
  });
  fs.writeFileSync(archivePath, archivedText);

  // Удаляем карточку из доски: история остаётся в git и в архивной записи.
  if (cardTracked) {
    const removed = git("rm", "-q", "--", cardRelative);
    if (!removed.ok) {
      fs.rmSync(cardPath, { force: true });
      // Удаление нужно всё равно зафиксировать в индексе, иначе путь карточки
      // в коммите не сойдётся.
      git("add", "-A", "--", cardRelative);
      console.error(`предупреждение: git rm не сработал (${removed.stderr.trim() || removed.code}) — файл удалён из дерева`);
    }
  } else {
    fs.rmSync(cardPath, { force: true });
  }
  // `git rm` последней карточки уносит и пустой каталог `.kanban/tasks` (git не
  // хранит пустые каталоги), а доска без него ломается: возвращаем на место.
  fs.mkdirSync(path.join(root, ".kanban", "tasks"), { recursive: true });

  // BOARD пересобирается внешним генератором (если он есть): карточки в отчёте
  // больше нет. Сбой генератора архив не отменяет — только предупреждение.
  if (doBoard) {
    const outcome = await syncBoard({ root, mode: "refresh" });
    boardInfo = {
      ok: outcome.ok === true,
      rebuilt: outcome.tool !== null,
      snapshot: outcome.snapshot,
      snapshotSkipped: outcome.snapshotSkipped ?? "",
      message: outcome.message,
    };
    if (!outcome.ok) console.error(`предупреждение: BOARD не пересобран: ${outcome.message}`);
  }
} finally {
  lock.release();
}

let committed = false;
let commitError = "";
let commitPaths = [];
if (doCommit && inGit) {
  commitPaths = cardTracked ? [cardRelative, archiveFile] : [archiveFile];
  const boardIgnored = git("check-ignore", "-q", "--", "BOARD.md").ok;
  if (boardInfo && boardInfo.rebuilt && !boardIgnored && fs.existsSync(path.join(root, "BOARD.md"))) {
    commitPaths.push("BOARD.md");
    git("add", "--", archiveFile, "BOARD.md");
  } else {
    git("add", "--", archiveFile);
  }
  const commit = git("commit", "-q", "-m", `kanban(${id}): archive`, "--", ...commitPaths);
  committed = commit.ok;
  if (!commit.ok) commitError = commit.stderr.trim() || `git commit завершился кодом ${commit.code}`;
}

if (asJson) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        root,
        id,
        card: cardRelative,
        archive: archiveFile,
        reason: String(reason).trim(),
        replacedBy: String(replacedBy).trim(),
        renamedFrom: String(renamedFrom).trim(),
        committed,
        commitError,
        board: boardInfo,
      },
      null,
      2,
    ),
  );
} else {
  console.log(`карточка #${id} → архив ${archiveFile}`);
  console.log(`причина: ${String(reason).trim()}${String(replacedBy).trim() !== "" ? `; заменена на #${replacedBy}` : ""}${String(renamedFrom).trim() !== "" ? `; переименована из #${renamedFrom}` : ""}`);
  if (doCommit && inGit) {
    if (committed) console.log(`закоммичено: ${commitPaths.join(" ")}`);
    else console.error(`предупреждение: архив записан, но не закоммичен (${commitError}); закоммитьте вручную: git add ${commitPaths.join(" ")} && git commit -m "kanban(${id}): archive"`);
  } else if (!inGit) {
    console.log("вне git: история файла — только на диске");
  } else {
    console.log(`--no-commit: закоммитьте вручную: git add ${cardRelative} ${archiveFile}`);
  }
}

// Журнал событий доски (#101): карточка ушла в архив. Ошибка журнала не ломает
// архив — он уже записан и закоммичен; --help сюда не доходит и журнал не трогает.
if (appendEvent) {
  try {
    appendEvent(root, {
      type: "card.archived",
      card: id,
      actor: process.env.DSH_SESSION_ID ?? "",
      reason: String(reason).trim(),
      replacedBy: String(replacedBy).trim(),
      renamedFrom: String(renamedFrom).trim(),
    });
  } catch {
    /* журнал — подсказка */
  }
}

process.exit(0);
