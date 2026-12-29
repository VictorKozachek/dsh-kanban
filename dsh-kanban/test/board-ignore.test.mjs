/**
 * Игнор артефактов и дубли карточек (ТЗ §5.6, карточка #097).
 *
 * Проверяем поведение, а не реализацию:
 *   - артефактные каталоги (`.build`, `target`, `.review-*`, `.dsh`, `.cache`,
 *     `node_modules`, `.git`) и рабочие деревья не считаются досками;
 *   - карточки открытых задач из `worktrees/` при этом читаются (это не артефакт);
 *   - клон доски в `.build/review/...` не появляется в списке досок;
 *   - один `id` у двух файлов `.kanban/tasks` — `duplicate_card`, а копии в
 *     артефактных клонах дублями не считаются;
 *   - список конфигурируемый: `ignore` из `.kanban/board.json`.
 *
 * Запуск: node dsh-kanban/test/board-ignore.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ARTIFACT_SEGMENTS,
  DEFAULT_IGNORE_SEGMENTS,
  WORKTREE_SEGMENTS,
  discoverBoards,
  findDuplicateCards,
  isArtifactName,
  isIgnoredArtifactPath,
  isIgnoredBoardPath,
  isWorktreeName,
  readBoardIgnore,
  segmentMatches,
} from "../lib/board-ignore.js";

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

/** Доска в temp-каталоге: `<root>/<где>/.kanban/tasks/<id>.md`. */
function mkBoard(root, where, cards = { "001": "todo" }) {
  const dir = where === "" ? root : path.join(root, where);
  fs.mkdirSync(path.join(dir, ".kanban", "tasks"), { recursive: true });
  for (const [id, status] of Object.entries(cards)) {
    fs.writeFileSync(
      path.join(dir, ".kanban", "tasks", `${id}.md`),
      ["---", `id: "${id}"`, `title: Карточка ${id}`, `status: ${status}`, "---", "", "## Задача", "Проба.", ""].join("\n"),
    );
  }
  return dir;
}

await check("список по умолчанию — из ТЗ §5.6 (9 сегментов), рабочие деревья отдельно", async () => {
  assert.deepEqual([...ARTIFACT_SEGMENTS], [".build", "target", ".review-*", ".dsh", ".cache", "node_modules", ".git"]);
  assert.deepEqual([...WORKTREE_SEGMENTS], ["worktrees", ".worktrees"]);
  assert.deepEqual([...DEFAULT_IGNORE_SEGMENTS], [...ARTIFACT_SEGMENTS, ...WORKTREE_SEGMENTS]);
  assert.equal(DEFAULT_IGNORE_SEGMENTS.length, 9);
});

await check("сегменты: артефакт, рабочее дерево, обычный каталог", async () => {
  for (const name of [".build", "target", ".review-123", ".dsh", ".cache", "node_modules", ".git"]) {
    assert.equal(isArtifactName(name), true, `${name} — артефакт`);
    assert.equal(isArtifactName(`${name}/вложенный`), false, "проверяется имя сегмента, не путь");
  }
  assert.equal(isArtifactName("worktrees"), false, "worktrees — не артефакт: оттуда читаются карточки");
  assert.equal(isArtifactName("src"), false);
  assert.equal(isWorktreeName("worktrees"), true);
  assert.equal(isWorktreeName(".worktrees"), true);
  assert.equal(isWorktreeName("src"), false);
  assert.equal(segmentMatches(".review-42", ".review-*"), true);
  assert.equal(segmentMatches(".review-42", ".review"), false, "без * — точное имя");
});

await check("путь: артефактные клоны исключаются, рабочие деревья — нет", async () => {
  const root = "/proj";
  const artifacts = [
    "/proj/.build/review/board",
    "/proj/a/target/x",
    "/proj/.review-1",
    "/proj/.dsh/storages",
    "/proj/.cache/boards",
    "/proj/node_modules/pkg",
    "/proj/.git/hooks",
    "/proj/sub/.build/x/.kanban/tasks",
  ];
  for (const target of artifacts) {
    assert.equal(isIgnoredArtifactPath(target, root), true, `${target} — артефакт`);
    assert.equal(isIgnoredBoardPath(target, root), true, `${target} — не доска`);
  }
  // Рабочее дерево задачи: не артефакт (карточки читаются), но и не доска.
  for (const target of ["/proj/worktrees/007", "/proj/worktrees/007/.kanban/tasks", "/proj/.worktrees/008"]) {
    assert.equal(isIgnoredArtifactPath(target, root), false, `${target} — источник карточек`);
    assert.equal(isIgnoredBoardPath(target, root), true, `${target} — не самостоятельная доска`);
  }
  assert.equal(isIgnoredArtifactPath("/proj/src/component", root), false);
  assert.equal(isIgnoredBoardPath("/proj/src/component", root), false);
});

await check("список конфигурируемый: .kanban/board.json → ignore", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-ignore-"));
  fs.mkdirSync(path.join(root, ".kanban"), { recursive: true });
  fs.writeFileSync(path.join(root, ".kanban", "board.json"), JSON.stringify({ ignore: ["tmp", "vendor/**"] }));
  assert.deepEqual(readBoardIgnore(root), ["tmp", "vendor/**"]);
  assert.equal(isIgnoredArtifactPath(path.join(root, "tmp", "x"), root, readBoardIgnore(root)), true);
  assert.equal(isIgnoredArtifactPath(path.join(root, "vendor", "lib", "x"), root, readBoardIgnore(root)), true);
  assert.equal(isIgnoredArtifactPath(path.join(root, "src"), root, readBoardIgnore(root)), false);
  assert.equal(isIgnoredBoardPath(path.join(root, "tmp", "x"), root, readBoardIgnore(root)), true);
  // Битый/отсутствующий конфиг — просто пустой список, без падений.
  fs.writeFileSync(path.join(root, ".kanban", "board.json"), "{ битый");
  assert.deepEqual(readBoardIgnore(root), []);
});

await check("discoverBoards: клоны и рабочие деревья не доски, настоящие доски находятся", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-discover-"));
  mkBoard(root, "");
  mkBoard(root, "a");
  mkBoard(root, "a/b");
  mkBoard(root, "sub/deep");
  // Клоны и артефакты с настоящими карточками внутри — не доски.
  mkBoard(root, "target/pkg");
  mkBoard(root, ".build/review");
  mkBoard(root, ".review-42");
  mkBoard(root, ".dsh/x");
  mkBoard(root, ".cache/y");
  mkBoard(root, "node_modules/pkg");
  mkBoard(root, ".git/hooks");
  mkBoard(root, "worktrees/001");
  mkBoard(root, ".worktrees/002");
  mkBoard(root, "build/out");
  mkBoard(root, "dist/out");
  mkBoard(root, "templates/board");
  // Git-worktree задачи (у него `.git` — файл) — тоже не доска.
  mkBoard(root, "tmp/wt-1");
  fs.writeFileSync(path.join(root, "tmp", "wt-1", ".git"), "gitdir: /repo/.git/worktrees/wt-1\n");
  // Скрытый каталог не доска.
  mkBoard(root, ".hidden/board");

  const found = discoverBoards(root, 6, []).map((dir) => path.relative(root, dir)).sort();
  assert.deepEqual(found, ["", "a", "a/b", "sub/deep"]);
});

await check("discoverBoards: ignore из board.json и из конфига плагина", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-discover-cfg-"));
  mkBoard(root, "");
  mkBoard(root, "a");
  mkBoard(root, "tmp/x");
  mkBoard(root, "vendor/lib");
  fs.writeFileSync(path.join(root, ".kanban", "board.json"), JSON.stringify({ ignore: ["tmp"] }));
  const found = discoverBoards(root, 6, []).map((dir) => path.relative(root, dir)).sort();
  assert.deepEqual(found, ["", "a", "vendor/lib"], "tmp из board.json исключён");

  const withConfig = discoverBoards(root, 6, [path.join(root, "vendor")]).map((dir) => path.relative(root, dir)).sort();
  assert.deepEqual(withConfig, ["", "a"], "абсолютный шаблон из конфига плагина тоже работает");
});

await check("duplicate_card: один id у двух файлов — ошибка; нормальная доска чиста", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-dup-"));
  mkBoard(root, "", { "001": "todo", "002": "in-progress" });
  let report = findDuplicateCards(root);
  assert.equal(report.ok, true);
  assert.deepEqual(report.duplicates, []);
  assert.equal(report.checked, 2);

  // Копия карточки в том же каталоге с тем же id (другое имя файла).
  fs.writeFileSync(
    path.join(root, ".kanban", "tasks", "001-copy.md"),
    ['---', 'id: "001"', "title: Копия", "status: todo", "---", ""].join("\n"),
  );
  report = findDuplicateCards(root);
  assert.equal(report.ok, false);
  assert.deepEqual(report.duplicates, [
    { id: "001", files: [".kanban/tasks/001-copy.md", ".kanban/tasks/001.md"] },
  ]);
});

await check("duplicate_card: копии в артефактных клонах дублями не считаются", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-dup-clone-"));
  mkBoard(root, "", { "001": "todo", "002": "todo" });
  // Клон доски в артефактных каталогах с теми же id — это не карточки доски.
  mkBoard(root, ".build/review", { "001": "todo", "002": "todo" });
  mkBoard(root, "target/out", { "001": "todo" });
  mkBoard(root, "worktrees/007", { "001": "in-progress", "002": "todo" });
  const report = findDuplicateCards(root);
  assert.equal(report.ok, true, JSON.stringify(report.duplicates));
  assert.equal(report.checked, 2, "проверяются только карточки самой доски");
});

await check("duplicate_card: id из front matter важнее имени файла", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-dup-id-"));
  mkBoard(root, "", { "001": "todo" });
  fs.writeFileSync(
    path.join(root, ".kanban", "tasks", "999.md"),
    ['---', 'id: "001"', "title: Переименованная копия", "status: todo", "---", ""].join("\n"),
  );
  const report = findDuplicateCards(root);
  assert.equal(report.ok, false);
  assert.deepEqual(report.duplicates[0].files, [".kanban/tasks/001.md", ".kanban/tasks/999.md"]);
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
