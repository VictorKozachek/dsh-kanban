/**
 * Архив карточек (ТЗ §5.5, карточка #096).
 *
 * Проверяем поведение, а не реализацию:
 *   - снятая карточка переезжает в `.kanban/archive/<id>.md` со статусом
 *     `dropped`, причиной (`archive_reason`), временем (`archived`) и ссылкой на
 *     замену/исходное имя (`replaced_by`/`renamed_from`);
 *   - карточка не теряется: файл остаётся в git, тело и поля сохраняются;
 *   - валидатор ловит физическое удаление (карточка была в HEAD, пропала с диска,
 *     архива нет), архив без причины и архив не в git.
 *
 * Запуск: node dsh-kanban/test/archive.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ARCHIVE_DIR,
  archiveEntries,
  archiveRelative,
  buildArchivedText,
  frontMatter,
  presentTaskIds,
  setFrontMatterField,
  validateArchive,
  yamlValue,
} from "../lib/archive.js";

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`   ok: ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`   ПРОВАЛ: ${name}\n      ${error.message}`);
  }
}

function git(root, ...args) {
  return spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" },
  });
}

/** Доска в temp-каталоге; `git: true` — репозиторий с закоммиченными карточками. */
function makeBoard({ git: useGit = true, cards = ["001", "002"] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-archive-"));
  fs.mkdirSync(path.join(root, ".kanban", "tasks"), { recursive: true });
  for (const id of cards) {
    fs.writeFileSync(
      path.join(root, ".kanban", "tasks", `${id}.md`),
      ['---', `id: "${id}"`, `title: Карточка ${id}`, "status: dropped", 'owner: ""', "---", "", "## Задача", `Сделать ${id}.`, ""].join("\n"),
    );
  }
  if (useGit) {
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
  }
  return root;
}

const CARD = [
  "---",
  'id: "042"',
  "title: Дубль задачи",
  "status: dropped",
  'owner: "session-1"',
  "tokens: 1200",
  "---",
  "",
  "## Задача",
  "Сделать что-то.",
  "",
  "- 2026-01-01T10:00:00Z [in-progress]",
  "  взял в работу",
  "",
].join("\n");

await check("раскладка архива: .kanban/archive/<id>.md", async () => {
  assert.equal(ARCHIVE_DIR, ".kanban/archive");
  assert.equal(archiveRelative("042"), ".kanban/archive/042.md");
});

await check("архивная карточка: dropped, время, причина, замена и запись в теле", async () => {
  const text = buildArchivedText(CARD, {
    at: "2026-01-02T12:00:00Z",
    reason: "дубль #043",
    replacedBy: "043",
  });
  const data = frontMatter(text);
  assert.equal(data.status, "dropped");
  assert.equal(data.archived, "2026-01-02T12:00:00Z");
  assert.equal(data.archive_reason, "дубль #043");
  assert.equal(data.replaced_by, "043");
  assert.equal(data.owner, "session-1", "остальные поля карточки сохранены");
  assert.equal(data.tokens, "1200");
  assert.match(text, /- 2026-01-02T12:00:00Z \[dropped\]/, "в теле — отметка архива");
  assert.match(text, /Архив: дубль #043 \(заменена на #043\)/);
  assert.match(text, /взял в работу/, "прежние заметки не потеряны");
  assert.equal(data.renamed_from, undefined);
});

await check("архив: переименование вместо замены и экранирование причины", async () => {
  const text = buildArchivedText(CARD, {
    at: "2026-01-02T12:00:00Z",
    reason: 'переименована: "QR" → "код"',
    renamedFrom: "017",
  });
  const data = frontMatter(text);
  assert.equal(data.archive_reason, 'переименована: "QR" → "код"', "кавычки в причине не ломают front matter");
  assert.equal(data.renamed_from, "017");
  assert.equal(data.replaced_by, undefined);
  assert.match(text, /переименована из #017/);
});

await check("setFrontMatterField: заменить существующее поле и добавить недостающее", async () => {
  const replaced = setFrontMatterField(CARD, "status", "dropped");
  assert.equal((replaced.match(/^status:/gm) ?? []).length, 1, "поле не дублируется");
  const added = setFrontMatterField(CARD, "archived", "2026-01-02T12:00:00Z");
  const data = frontMatter(added);
  assert.equal(data.archived, "2026-01-02T12:00:00Z");
  assert.match(added, /^---\n[\s\S]*\n---\n/, "front matter остаётся первым блоком");
});

await check("yamlValue: простые значения без кавычек, сложные — в кавычках", async () => {
  assert.equal(yamlValue("дубль #043"), "дубль #043");
  assert.equal(yamlValue(""), '""');
  assert.equal(yamlValue('a "b"'), '"a \\"b\\""');
  assert.equal(yamlValue("#1: начало"), '"#1: начало"');
});

await check("валидатор: вне git физическое удаление не проверяем", async () => {
  const root = makeBoard({ git: false });
  fs.rmSync(path.join(root, ".kanban", "tasks", "001.md"));
  const report = validateArchive(root);
  assert.equal(report.tasksKnown, false);
  assert.deepEqual(report.deleted, []);
  assert.equal(report.ok, true);
});

await check("валидатор: удалённая карточка без архива — нарушение", async () => {
  const root = makeBoard();
  assert.deepEqual(validateArchive(root).deleted, [], "пока карточки на месте — всё хорошо");
  fs.rmSync(path.join(root, ".kanban", "tasks", "001.md"));
  const report = validateArchive(root);
  assert.deepEqual(report.deleted, ["001"], "пропавшая карточка должна быть в deleted");
  assert.equal(report.ok, false);
});

await check("валидатор: архив с причиной закрывает удаление", async () => {
  const root = makeBoard();
  const archived = buildArchivedText(
    fs.readFileSync(path.join(root, ".kanban", "tasks", "001.md"), "utf8"),
    { at: "2026-01-02T12:00:00Z", reason: "дубль #002", replacedBy: "002" },
  );
  fs.mkdirSync(path.join(root, ".kanban", "archive"), { recursive: true });
  fs.writeFileSync(path.join(root, ".kanban", "archive", "001.md"), archived);
  fs.rmSync(path.join(root, ".kanban", "tasks", "001.md"));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "archive 001");
  const report = validateArchive(root);
  assert.deepEqual(report.deleted, []);
  assert.deepEqual(report.archived, ["001"]);
  assert.deepEqual(report.noReason, []);
  assert.deepEqual(report.untracked, [], "архив закоммичен");
  assert.equal(report.ok, true);
});

await check("валидатор: архив без причины — noReason, незакоммиченный — untracked", async () => {
  const root = makeBoard();
  fs.mkdirSync(path.join(root, ".kanban", "archive"), { recursive: true });
  const bare = ['---', 'id: "001"', 'title: Без причины', "status: dropped", "---", ""].join("\n");
  fs.writeFileSync(path.join(root, ".kanban", "archive", "001.md"), bare);
  let report = validateArchive(root);
  assert.deepEqual(report.noReason, ["001"], "причина обязательна");
  assert.deepEqual(report.untracked, ["001"], "архив не в git");
  assert.equal(report.ok, false);

  fs.writeFileSync(
    path.join(root, ".kanban", "archive", "001.md"),
    buildArchivedText(fs.readFileSync(path.join(root, ".kanban", "tasks", "001.md"), "utf8"), {
      at: "2026-01-02T12:00:00Z",
      reason: "снята",
    }),
  );
  git(root, "add", "-A");
  git(root, "commit", "-qm", "archive");
  report = validateArchive(root);
  assert.deepEqual(report.noReason, []);
  assert.deepEqual(report.untracked, []);
  assert.equal(report.ok, true);
});

await check("archiveEntries: причина, замена, время, отслеживание", async () => {
  const root = makeBoard();
  fs.mkdirSync(path.join(root, ".kanban", "archive"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".kanban", "archive", "001.md"),
    buildArchivedText(fs.readFileSync(path.join(root, ".kanban", "tasks", "001.md"), "utf8"), {
      at: "2026-01-02T12:00:00Z",
      reason: "переименована",
      renamedFrom: "017",
    }),
  );
  fs.rmSync(path.join(root, ".kanban", "tasks", "001.md"));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "archive 001");
  const entries = archiveEntries(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, "001");
  assert.equal(entries[0].reason, "переименована");
  assert.equal(entries[0].renamedFrom, "017");
  assert.equal(entries[0].at, "2026-01-02T12:00:00Z");
  assert.equal(entries[0].tracked, true);
  assert.deepEqual(presentTaskIds(root), ["002"], "карточка ушла с доски, соседняя осталась");
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
