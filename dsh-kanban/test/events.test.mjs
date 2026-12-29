/**
 * Журнал событий доски (ТЗ §5.7, карточка #101): `.kanban/.events/*.jsonl`.
 *
 * Проверяем: запись/чтение JSONL (кто/что/когда), суточные файлы UTC, фильтры,
 * битые строки не роняют чтение, события из рабочего дерева едут в журнал
 * основного чекаута, CLI `bin/kanban-event.mjs`, и что скрипты набора реально
 * пишут события: `task-new` → `card.created`, `task-move` →
 * `card.assigned`/`card.status_changed`/`card.merged` (с `tracker`/`trackerMissing`).
 *
 * Запуск: node dsh-kanban/test/events.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  appendEvent,
  boardEventsRoot,
  dayStamp,
  eventFile,
  eventsDir,
  lastEvent,
  listEventFiles,
  readEvents,
} from "../lib/events.js";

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

const PROJECT = path.resolve(import.meta.dirname, "..", "..");
const NOW = Date.parse("2026-12-29T12:00:00Z");

function makeBoard() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-events-"));
  fs.mkdirSync(path.join(root, ".kanban", "tasks"), { recursive: true });
  return root;
}

await check("appendEvent: суточный jsonl, поля at/type/board, пустые не пишутся", async () => {
  const root = makeBoard();
  const record = appendEvent(
    root,
    { type: "card.status_changed", card: "007", from: "todo", to: "in-progress", actor: "session-a", owner: "", extra: undefined },
    { now: NOW },
  );
  assert.equal(record.at, "2026-12-29T12:00:00.000Z");
  assert.equal(record.type, "card.status_changed");
  assert.equal(record.board, root);
  assert.equal(record.card, "007");
  assert.equal(record.from, "todo");
  assert.equal(record.actor, "session-a");
  assert.equal("owner" in record, false, "пустой owner не пишется");
  assert.equal("extra" in record, false, "undefined не пишется");

  const file = eventFile(root, NOW);
  assert.equal(file, path.join(root, ".kanban", ".events", "2026-12-29.jsonl"));
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), record);

  // Второе событие — вторая строка того же файла, день следующий — новый файл.
  appendEvent(root, { type: "deliver.delivered", card: "007", session: "session-b" }, { now: NOW + 1000 });
  appendEvent(root, { type: "lock.acquired", actor: "session-a" }, { now: NOW + 24 * 60 * 60 * 1000 });
  assert.deepEqual(listEventFiles(root), ["2026-12-29.jsonl", "2026-12-30.jsonl"]);
  assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 2);
});

await check("readEvents: последние N в хронологическом порядке, фильтры type/card/since", async () => {
  const root = makeBoard();
  appendEvent(root, { type: "card.created", card: "001", actor: "a" }, { now: NOW });
  appendEvent(root, { type: "card.status_changed", card: "001", from: "todo", to: "in-progress" }, { now: NOW + 1000 });
  appendEvent(root, { type: "deliver.busy", card: "001", session: "s" }, { now: NOW + 2000 });
  appendEvent(root, { type: "card.created", card: "002" }, { now: NOW + 3000 });

  assert.deepEqual(readEvents(root).map((item) => item.type), ["card.created", "card.status_changed", "deliver.busy", "card.created"]);
  assert.deepEqual(readEvents(root, { limit: 2 }).map((item) => item.card), ["001", "002"]);
  assert.deepEqual(readEvents(root, { type: "card.created" }).map((item) => item.card), ["001", "002"]);
  assert.deepEqual(readEvents(root, { card: "001" }).map((item) => item.type), ["card.created", "card.status_changed", "deliver.busy"]);
  assert.equal(readEvents(root, { since: new Date(NOW + 1500).toISOString() }).length, 2);
  assert.equal(readEvents(root, { limit: 0 }).length, 0, "limit 0 — пусто");
  assert.equal(lastEvent(root).card, "002");
});

await check("битая строка журнала не роняет чтение", async () => {
  const root = makeBoard();
  appendEvent(root, { type: "card.created", card: "001" }, { now: NOW });
  fs.appendFileSync(eventFile(root, NOW), "{ не json\n");
  appendEvent(root, { type: "card.created", card: "002" }, { now: NOW + 1000 });
  const events = readEvents(root);
  assert.deepEqual(events.map((item) => item.card), ["001", "002"]);
  // Файла/каталога нет — пустой журнал, не исключение.
  assert.deepEqual(readEvents(fs.mkdtempSync(path.join(os.tmpdir(), "kanban-events-empty-"))), []);
  assert.deepEqual(listEventFiles(fs.mkdtempSync(path.join(os.tmpdir(), "kanban-events-empty2-"))), []);
  assert.equal(lastEvent(fs.mkdtempSync(path.join(os.tmpdir(), "kanban-events-empty3-"))), null);
});

await check("события из рабочего дерева едут в журнал основного чекаута", async () => {
  const root = makeBoard();
  const worktree = path.join(root, "worktrees", "001");
  fs.mkdirSync(path.join(worktree, ".kanban", "tasks"), { recursive: true });
  fs.writeFileSync(path.join(worktree, ".git"), "gitdir: /tmp/fake\n");
  assert.equal(boardEventsRoot(worktree), root);
  assert.equal(boardEventsRoot(root), root);
  assert.equal(boardEventsRoot(path.join(root, "worktrees", "001", "sub")), path.join(root, "worktrees", "001", "sub"), "вложенный каталог не путается с деревом");

  appendEvent(worktree, { type: "card.status_changed", card: "001", from: "in-progress", to: "in-review" }, { now: NOW });
  assert.equal(eventsDir(worktree), path.join(root, ".kanban", ".events"));
  assert.deepEqual(readEvents(root).map((item) => item.card), ["001"]);
  assert.deepEqual(readEvents(worktree).map((item) => item.card), ["001"], "чтение из дерева видит тот же журнал");
  assert.equal(fs.existsSync(path.join(worktree, ".kanban", ".events")), false, "в дереве журнал не создаётся");
});

await check("CLI kanban-event: пишет событие, ошибки аргументов — код 2", async () => {
  const root = makeBoard();
  const cli = path.join(PROJECT, "bin", "kanban-event.mjs");
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const ok = run(["--root", root, "--type", "card.status_changed", "--card", "007", "--from", "todo", "--to", "in-progress", "--actor", "sess-a", "--field", "detail=x", "--bool", "flag"]);
  assert.equal(ok.status, 0, ok.stderr);
  const events = readEvents(root);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "card.status_changed");
  assert.equal(events[0].actor, "sess-a");
  assert.equal(events[0].detail, "x");
  assert.equal(events[0].flag, true);
  assert.equal(run(["--root", root]).status, 2, "без --type — ошибка аргументов");
  assert.equal(run(["--root", path.join(root, "нет-доски"), "--type", "x"]).status, 2, "нет доски — ошибка");
});

/** Мини-репозиторий доски: скрипты и журнал, как их копирует kanban-init. */
function makeScriptRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-events-repo-"));
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.mkdirSync(path.join(root, "dsh-kanban", "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, ".kanban", "tasks"), { recursive: true });
  for (const name of ["task-new.sh", "task-move.sh", "kanban-event.sh", "kanban-event.mjs", "node.sh"]) {
    fs.copyFileSync(path.join(PROJECT, "bin", name), path.join(root, "bin", name));
    fs.chmodSync(path.join(root, "bin", name), 0o755);
  }
  fs.copyFileSync(path.join(PROJECT, "dsh-kanban", "lib", "events.js"), path.join(root, "dsh-kanban", "lib", "events.js"));
  fs.writeFileSync(path.join(root, ".gitignore"), "worktrees/\n**/.kanban/.events/\n**/.kanban/.metrics.json\n**/.kanban/.locks/\n");
  for (const args of [["init", "-q", "-b", "main", "."], ["config", "user.email", "test@example.com"], ["config", "user.name", "test"], ["add", "."], ["commit", "-qm", "init"]]) {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  }
  return root;
}

function runScript(root, name, args = [], env = {}) {
  return spawnSync(path.join(root, "bin", name), args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, DSH_SESSION_ID: "sess-a", LC_ALL: "C", ...env },
  });
}

await check("скрипты пишут card.created/assigned/status_changed/merged с tracker", async () => {
  const root = makeScriptRepo();
  const created = runScript(root, "task-new.sh", ["Задача про события", "--no-worktree"]);
  assert.equal(created.status, 0, `${created.stderr}\n${created.stdout}`);
  const afterCreate = readEvents(root);
  assert.equal(afterCreate.length, 1);
  assert.equal(afterCreate[0].type, "card.created");
  assert.equal(afterCreate[0].card, "001");
  assert.equal(afterCreate[0].status, "todo");
  assert.equal(afterCreate[0].actor, "sess-a");

  // Асайн: backlog → todo с владельцем — card.assigned (владелец сменился с пустого).
  runScript(root, "task-new.sh", ["Вторая", "--backlog", "--no-worktree"]);
  const assign = runScript(root, "task-move.sh", ["002", "todo", "--owner", "sess-b"], { DSH_SESSION_ID: "orch-1" });
  assert.equal(assign.status, 0, `${assign.stderr}\n${assign.stdout}`);
  const assigned = readEvents(root, { type: "card.assigned" });
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0].card, "002");
  assert.equal(assigned[0].from ?? "", "", "прежнего владельца не было");
  assert.equal(assigned[0].to, "sess-b");
  assert.equal(assigned[0].actor, "orch-1");

  // Взятие в работу: todo → in-progress — card.status_changed.
  const take = runScript(root, "task-move.sh", ["002", "in-progress", "--owner", "sess-b", "--role", "worker"], { DSH_SESSION_ID: "sess-b" });
  assert.equal(take.status, 0, `${take.stderr}\n${take.stdout}`);
  const moved = readEvents(root, { type: "card.status_changed", card: "002" });
  assert.equal(moved.length, 2, "асайн (backlog → todo) и взятие в работу — два перехода");
  assert.equal(moved[0].from, "backlog");
  assert.equal(moved[0].to, "todo");
  assert.equal(moved[1].from, "todo");
  assert.equal(moved[1].to, "in-progress");
  assert.equal(moved[1].actor, "sess-b");

  // merged без tracker — card.merged с trackerMissing.
  fs.writeFileSync(
    path.join(root, ".kanban", "tasks", "003.md"),
    '---\nid: "003"\ntitle: Слитая без трекера\nstatus: ready\nowner: "sess-b"\nupdated: "2026-12-29T12:00:00Z"\n---\n',
  );
  const merged = runScript(root, "task-move.sh", ["003", "merged", "--force"], { DSH_SESSION_ID: "orch-1" });
  assert.equal(merged.status, 0, `${merged.stderr}\n${merged.stdout}`);
  const mergeEvents = readEvents(root, { type: "card.merged", card: "003" });
  assert.equal(mergeEvents.length, 1);
  assert.equal(mergeEvents[0].trackerMissing, true, "merged без tracker должен нести trackerMissing");
  assert.equal(mergeEvents[0].to, "merged");

  // merged с tracker — флаг не ставится, значение едет в событии.
  fs.writeFileSync(
    path.join(root, ".kanban", "tasks", "004.md"),
    '---\nid: "004"\ntitle: Слитая с трекером\nstatus: ready\nowner: "sess-b"\ntracker: "ABC-4"\nupdated: "2026-12-29T12:00:00Z"\n---\n',
  );
  runScript(root, "task-move.sh", ["004", "merged", "--force"]);
  const withTracker = readEvents(root, { type: "card.merged", card: "004" });
  assert.equal(withTracker.length, 1);
  assert.equal(withTracker[0].tracker, "ABC-4");
  assert.equal(withTracker[0].trackerMissing, undefined);

  // Журнал не попал в git-коммиты карточки (служебный и игнорируется).
  const status = spawnSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" });
  assert.equal(status.stdout.includes(".events"), false, `журнал не должен пачкать git status: ${status.stdout}`);
  const tracked = spawnSync("git", ["-C", root, "ls-files"], { encoding: "utf8" });
  assert.equal(tracked.stdout.includes(".events"), false, "журнал не должен коммититься");
});

await check("task-archive: card.archived при реальном снятии; --help журнал не трогает", async () => {
  const root = makeScriptRepo();
  fs.writeFileSync(
    path.join(root, ".kanban", "tasks", "001.md"),
    '---\nid: "001"\ntitle: Снимаемая\nstatus: dropped\nowner: "sess-a"\n---\n',
  );
  const archiveCli = path.join(PROJECT, "bin", "task-archive.mjs");
  const run = (args) =>
    spawnSync(process.execPath, [archiveCli, ...args], {
      cwd: PROJECT,
      encoding: "utf8",
      env: { ...process.env, DSH_SESSION_ID: "sess-a" },
    });

  // --help — только справка, журнал не должен появляться.
  const help = run(["--root", root, "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.deepEqual(readEvents(root), [], "--help не должен писать события");
  assert.equal(fs.existsSync(path.join(root, ".kanban", ".events")), false);

  // Реальное снятие в архив — card.archived с карточкой, причиной и заменой.
  const archived = run(["001", "--root", root, "--reason", "дубль #002", "--replaced-by", "002", "--no-commit"]);
  assert.equal(archived.status, 0, `${archived.stderr}\n${archived.stdout}`);
  const events = readEvents(root);
  assert.equal(events.length, 1, `события: ${JSON.stringify(events)}`);
  assert.equal(events[0].type, "card.archived");
  assert.equal(events[0].card, "001");
  assert.equal(events[0].reason, "дубль #002");
  assert.equal(events[0].replacedBy, "002");
  assert.equal(events[0].actor, "sess-a");
  assert.equal(events[0].renamedFrom, undefined);
  assert.equal(fs.existsSync(path.join(root, ".kanban", "archive", "001.md")), true);
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
