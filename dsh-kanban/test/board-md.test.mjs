/**
 * BOARD.md и внешний kanban_sync (карточка #100, ТЗ §5.3).
 *
 * Проверяем поведение, а не реализацию:
 *   - плагин НЕ генерирует BOARD: он находит внешний `tools/kanban_sync.*`,
 *     зовёт его (`--all`, `--all --check`) и показывает результат;
 *   - снапшот после пересборки позволяет увидеть затирание (дифф строк);
 *   - потерянный заголовок «BOARD — .» и пропавшие владельцы видны;
 *   - инструмента нет — это норма (BOARD проектом не ведётся), а не поломка.
 *
 * Запуск: node dsh-kanban/test/board-md.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BOARD_FILE,
  boardDiff,
  boardMetadata,
  boardSyncArgs,
  describeCommand,
  findBoardSyncTool,
  interpreterFor,
  readBoard,
  readSnapshot,
  runBoardSync,
  snapshotPath,
  syncBoard,
  writeSnapshot,
} from "../lib/board-md.js";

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

const STUB = path.resolve(import.meta.dirname, "fixtures", "kanban_sync_stub.mjs");

/** Доска во временном каталоге: карточки + внешний sync (заглушка). */
function makeBoard({ tool = true, cards = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-board-md-"));
  fs.mkdirSync(path.join(root, ".kanban", "tasks"), { recursive: true });
  if (cards) {
    fs.writeFileSync(
      path.join(root, ".kanban", "tasks", "001.md"),
      ['---', 'id: "001"', 'status: todo', 'title: Первая', 'owner: session-abc', '---', ""].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, ".kanban", "tasks", "002.md"),
      ['---', 'id: "002"', 'status: in-progress', 'title: Вторая', 'owner: ""', '---', ""].join("\n"),
    );
  }
  if (tool) {
    fs.mkdirSync(path.join(root, "tools"), { recursive: true });
    fs.copyFileSync(STUB, path.join(root, "tools", "kanban_sync.mjs"));
  }
  return root;
}

await check("инструмент ищется в типовом месте, а явный путь главнее", async () => {
  const root = makeBoard();
  const found = findBoardSyncTool({ root, env: {} });
  assert.ok(found && !found.missing, "типовое место tools/kanban_sync.mjs не найдено");
  assert.equal(found.source, "auto");
  assert.equal(found.path, path.join(root, "tools", "kanban_sync.mjs"));

  const explicit = findBoardSyncTool({ root, config: { boardSync: "tools/kanban_sync.mjs" }, env: {} });
  assert.equal(explicit.source, "config");
  assert.equal(explicit.path, path.join(root, "tools", "kanban_sync.mjs"));

  const fromEnv = findBoardSyncTool({ root, env: { KANBAN_BOARD_SYNC: path.join(root, "tools", "kanban_sync.mjs") } });
  assert.equal(fromEnv.source, "config", "KANBAN_BOARD_SYNC — тот же явный путь");

  const none = findBoardSyncTool({ root: makeBoard({ tool: false }), env: {} });
  assert.equal(none, null, "без инструмента — null, а не ошибка");

  const missing = findBoardSyncTool({ root, config: { boardSync: "tools/nope.py" }, env: {} });
  assert.equal(missing.missing, path.join(root, "tools", "nope.py"), "явный несуществующий путь виден вызывающему");
});

await check("интерпретатор выбирается по расширению", async () => {
  assert.equal(interpreterFor("/x/kanban_sync.py").command, "python3");
  assert.equal(interpreterFor("/x/kanban_sync.sh").command, "bash");
  assert.equal(interpreterFor("/x/kanban_sync.mjs").command, process.execPath);
});

await check("аргументы: пересборка --all, сверка --all --check", async () => {
  assert.deepEqual(boardSyncArgs("refresh", "/board"), ["--all", "--dir", "/board"]);
  assert.deepEqual(boardSyncArgs("check", "/board"), ["--all", "--check", "--dir", "/board"]);
  const tool = { command: "node", prefixArgs: [], path: "/board/tools/kanban_sync.mjs" };
  assert.match(describeCommand(tool, ["--all"]), /kanban_sync\.mjs --all$/);
});

await check("пересборка зовёт внешний инструмент и пишет BOARD", async () => {
  const root = makeBoard();
  const tool = findBoardSyncTool({ root, env: {} });
  const run = await runBoardSync({ root, tool, mode: "refresh" });
  assert.equal(run.ok, true, run.stderr);
  assert.equal(run.code, 0);
  const board = readBoard(root);
  assert.ok(board && board.includes("# BOARD —"), "BOARD.md не создан внешним инструментом");
  assert.match(board, /#001 \[todo\] Первая — session-abc/, "в отчёте нет карточки с владельцем");
  const checkRun = await runBoardSync({ root, tool, mode: "check" });
  assert.equal(checkRun.ok, true, "сверка сразу после пересборки должна проходить");
});

await check("сверка ловит расхождения и возвращает код 1", async () => {
  const root = makeBoard();
  const tool = findBoardSyncTool({ root, env: {} });
  await runBoardSync({ root, tool, mode: "refresh" });
  fs.writeFileSync(path.join(root, BOARD_FILE), "# BOARD — .\n");
  const checkRun = await runBoardSync({ root, tool, mode: "check" });
  assert.equal(checkRun.ok, false);
  assert.equal(checkRun.code, 1);
  assert.match(checkRun.stderr, /расхождений/);
});

await check("падение инструмента и таймаут видны", async () => {
  const root = makeBoard();
  const tool = findBoardSyncTool({ root, env: {} });
  const failedRun = await runBoardSync({ root, tool, mode: "refresh", env: { ...process.env, STUB_FAIL: "1" } });
  assert.equal(failedRun.ok, false);
  assert.equal(failedRun.code, 2);
  assert.match(failedRun.stderr, /смоделированный сбой/);

  const slow = await runBoardSync({ root, tool, mode: "refresh", timeoutMs: 150, env: { ...process.env, STUB_SLEEP_MS: "1500" } });
  assert.equal(slow.ok, false);
  assert.equal(slow.timedOut, true, "таймаут должен отличаться от обычного отказа");
});

await check("снапшот: хеш, размер, история последних пересборок", async () => {
  const root = makeBoard();
  const tool = findBoardSyncTool({ root, env: {} });
  await runBoardSync({ root, tool, mode: "refresh" });
  const first = writeSnapshot(root, { text: readBoard(root), tool, command: "test run 1" });
  assert.equal(first.lines > 0, true);
  assert.match(first.hash, /^sha256:/);
  assert.equal(readSnapshot(root).command, "test run 1");
  for (let index = 2; index <= 7; index += 1) {
    writeSnapshot(root, { text: readBoard(root) + `\n<!-- ${index} -->\n`, tool, command: `test run ${index}` });
  }
  const snapshot = readSnapshot(root);
  assert.equal(snapshot.history.length, 5, "история ограничена пятью записями");
  assert.equal(snapshot.history.at(-1).lines, snapshot.lines);
  assert.ok(fs.existsSync(snapshotPath(root)));
});

await check("дифф: совпадение, правка и затирание", async () => {
  const root = makeBoard();
  const tool = findBoardSyncTool({ root, env: {} });
  await runBoardSync({ root, tool, mode: "refresh" });
  writeSnapshot(root, { text: readBoard(root), tool, command: "test run" });

  const same = boardDiff(root);
  assert.equal(same.available, true);
  assert.equal(same.changed, false, "сразу после снапшота BOARD совпадает");

  fs.appendFileSync(path.join(root, BOARD_FILE), "\n- ручная правка\n");
  const edited = boardDiff(root);
  assert.equal(edited.changed, true);
  assert.equal(edited.wiped, false, "одна дописанная строка — не затирание");
  assert.equal(edited.added >= 1, true);

  fs.writeFileSync(path.join(root, BOARD_FILE), "# BOARD — .\n");
  const wiped = boardDiff(root);
  assert.equal(wiped.changed, true);
  assert.equal(wiped.wiped, true, "огирызок вместо отчёта — затирание");
  assert.equal(wiped.removed > 0, true);

  fs.rmSync(path.join(root, BOARD_FILE));
  const gone = boardDiff(root);
  assert.equal(gone.present, false);
  assert.equal(gone.wiped, true);
});

await check("дифф без снапшота честно говорит, что сравнивать не с чем", async () => {
  const root = makeBoard();
  const diff = boardDiff(root);
  assert.equal(diff.available, false);
});

await check("метаданные: потерянный заголовок и пропавшие владельцы", async () => {
  const root = makeBoard();
  const tool = findBoardSyncTool({ root, env: {} });
  await runBoardSync({ root, tool, mode: "refresh" });
  const healthy = boardMetadata(root);
  assert.equal(healthy.titleLost, false);
  assert.deepEqual(healthy.ownersMissing, []);
  assert.equal(healthy.ownersChecked, 1, "владелец карточки проверен");

  fs.writeFileSync(path.join(root, BOARD_FILE), "# BOARD — .\n- #001 [todo] Первая — —\n");
  const broken = boardMetadata(root);
  assert.equal(broken.titleLost, true, "«BOARD — .» — потерянный заголовок");
  assert.deepEqual(broken.ownersMissing, ["session-abc"], "владелец не попал в отчёт");
});

await check("syncBoard без инструмента — не ошибка: BOARD просто не ведётся", async () => {
  const root = makeBoard({ tool: false });
  const outcome = await syncBoard({ root, env: {} });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.tool, null);
  assert.match(outcome.message, /kanban_sync не найден/);
});

await check("syncBoard: пересборка снимает снапшот, сверка ловит затирание", async () => {
  const root = makeBoard();
  const refreshed = await syncBoard({ root, env: {} });
  assert.equal(refreshed.ok, true, refreshed.message);
  assert.ok(refreshed.snapshot, "снапшот должен появиться после пересборки");
  assert.equal(refreshed.diff.changed, false);
  assert.match(refreshed.message, /BOARD пересобран/);

  const checked = await syncBoard({ root, mode: "check", env: {} });
  assert.equal(checked.ok, true, checked.message);
  assert.match(checked.message, /расхождений нет/);

  fs.writeFileSync(path.join(root, BOARD_FILE), "# BOARD — .\n");
  const tampered = await syncBoard({ root, mode: "check", env: {} });
  assert.equal(tampered.ok, false);
  assert.match(tampered.message, /расходится|затёрт/);
  assert.equal(tampered.metadata.titleLost, true);
});

await check("syncBoard: сбой инструмента не выдаёт себя за успех", async () => {
  const root = makeBoard();
  const outcome = await syncBoard({ root, env: { ...process.env, STUB_FAIL: "1" } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 2);
  assert.match(outcome.message, /BOARD не пересобран/);
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
