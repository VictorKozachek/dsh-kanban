/**
 * Метрики доски (ТЗ §5.7, карточка #101): `.kanban/.metrics.json`, CLI
 * `bin/board-metrics.mjs` и YouTrack-расхождения по `tracker`.
 *
 * Проверяем: счётчики статусов, WIP и лимит, возраст в статусе, файловую очередь
 * нарядов, tracker (`merged` без `tracker`/с заглушкой только на доске, которая
 * трекером пользуется), последнее событие журнала; только чтение при подсчёте и
 * `--no-write`; запись файла атомарно; коды `--check`.
 *
 * Запуск: node dsh-kanban/test/metrics.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  computeMetrics,
  metricsFile,
  metricsIssues,
  metricsSummary,
  readMetrics,
  readWipLimit,
  writeMetrics,
} from "../lib/metrics.js";
import { appendEvent } from "../lib/events.js";
import { boardUsesTracker, isPlaceholderTracker, trackerIssues, trackerValue } from "../lib/tracker.js";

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

function cardText(id, status, extra = {}) {
  const fields = [
    `id: "${id}"`,
    `title: Задача ${id}`,
    `status: ${status}`,
    `owner: "${extra.owner ?? ""}"`,
    `role: "${extra.role ?? ""}"`,
    `since: "${extra.since ?? ""}"`,
    `updated: "${extra.updated ?? "2026-12-29T00:00:00Z"}"`,
  ];
  if (extra.tracker !== undefined) fields.push(`tracker: "${extra.tracker}"`);
  return ["---", ...fields, "---", ""].join("\n");
}

function makeBoard() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-metrics-"));
  fs.mkdirSync(path.join(root, ".kanban", "tasks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".kanban", "board.json"), JSON.stringify({ minTodo: 1, maxWip: 2 }));
  const write = (dir, name, text) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  const tasks = path.join(root, ".kanban", "tasks");
  write(tasks, "001.md", cardText("001", "in-progress", { owner: "sess-a", role: "worker", since: "2026-12-28T00:00:00Z", updated: "2026-12-28T00:00:00Z" }));
  write(tasks, "002.md", cardText("002", "in-review", { owner: "sess-a", since: "2026-12-29T00:00:00Z" }));
  write(tasks, "003.md", cardText("003", "testing", { owner: "sess-b", since: "2026-12-29T06:00:00Z" }));
  write(tasks, "004.md", cardText("004", "ready", { owner: "sess-b" }));
  write(tasks, "005.md", cardText("005", "merged", { owner: "sess-a", tracker: "ABC-5" }));
  write(tasks, "006.md", cardText("006", "merged", { owner: "sess-a" }));
  write(tasks, "007.md", cardText("007", "merged", { owner: "sess-a", tracker: "TBD" }));
  write(tasks, "008.md", cardText("008", "todo", { updated: "2026-12-20T00:00:00Z" }));
  write(tasks, "009.md", cardText("009", "backlog"));
  write(tasks, "010.md", cardText("010", "blocked", { owner: "sess-a", since: "2026-12-29T10:00:00Z" }));
  write(tasks, "011.md", cardText("011", "dropped"));
  write(tasks, "012.md", cardText("012", "weird"));
  // Карточка открытой задачи в рабочем дереве — свежее основной, статус берётся из ветки.
  write(
    path.join(root, "worktrees", "001", ".kanban", "tasks"),
    "001.md",
    cardText("001", "in-review", { owner: "sess-a", role: "worker", since: "2026-12-28T12:00:00Z", updated: "2026-12-29T06:00:00Z" }),
  );
  // Очередь нарядов: busy (2 попытки) и failed (1 попытка).
  fs.writeFileSync(
    path.join(root, ".kanban", ".watcher-pending.json"),
    JSON.stringify({
      "002:review:2026-12-29": { cardId: "002", status: "in-review", attempts: 2, lastStatus: "busy", lastError: "agent busy", lastAttemptAt: "2026-12-29T10:00:00Z" },
      "003:test:2026-12-29": { cardId: "003", status: "testing", attempts: 1, lastStatus: "failed", lastError: "boom", lastAttemptAt: "2026-12-29T11:00:00Z" },
    }),
  );
  appendEvent(root, { type: "card.status_changed", card: "002", from: "todo", to: "in-review" }, { now: NOW });
  return root;
}

function treeSnapshot(root) {
  const files = [];
  const walk = (dir, prefix = "") => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full, rel);
      else files.push(`${rel}:${stat.size}:${fs.readFileSync(full, "utf8")}`);
    }
  };
  walk(root);
  return files.join("\n");
}

await check("computeMetrics: статусы, WIP, возраст, очередь, tracker, события", async () => {
  const root = makeBoard();
  const metrics = computeMetrics({ root, now: NOW });
  assert.equal(metrics.version, 1);
  assert.equal(metrics.board, root);
  assert.equal(metrics.generatedAt, "2026-12-29T12:00:00.000Z");

  assert.equal(metrics.cards.total, 12);
  assert.equal(metrics.cards.byStatus["in-progress"], 0, "001 ушла в in-review по карточке из ветки");
  assert.equal(metrics.cards.byStatus["in-review"], 2, "001 (ветка) и 002");
  assert.equal(metrics.cards.byStatus.testing, 1);
  assert.equal(metrics.cards.byStatus.ready, 1);
  assert.equal(metrics.cards.byStatus.merged, 3);
  assert.equal(metrics.cards.byStatus.todo, 1);
  assert.equal(metrics.cards.byStatus.backlog, 1);
  assert.equal(metrics.cards.byStatus.blocked, 1);
  assert.equal(metrics.cards.byStatus.dropped, 1);
  assert.equal(metrics.cards.byStatus.unknown, 1);
  assert.deepEqual(metrics.cards.unknownStatus, [{ id: "012", raw: "weird" }]);
  assert.equal(metrics.cards.inWorktree, 1);

  assert.equal(metrics.wip.count, 3, "in-review ×2 + testing");
  assert.equal(metrics.wip.limit, 2, "maxWip из board.json");
  assert.equal(metrics.wip.overLimit, true);
  assert.deepEqual(metrics.wip.cards.map((card) => card.id).sort(), ["001", "002", "003"]);

  assert.equal(metrics.age.byStatus["in-review"].count, 2);
  assert.equal(metrics.age.byStatus["in-review"].oldestHours, 24, "001 с 2026-12-28T12:00 → 24 ч");
  assert.equal(metrics.age.byStatus["in-review"].oldestId, "001");
  assert.equal(metrics.age.byStatus.todo.oldestHours, 228, "008 с 2026-12-20 → 228 ч");

  assert.equal(metrics.undelivered.count, 2);
  assert.deepEqual(metrics.undelivered.byStatus, { busy: 1, failed: 1 });
  assert.equal(metrics.undelivered.oldestHours, 2, "busy с 10:00 → 2 ч");
  assert.equal(metrics.undelivered.entries.length, 2);
  assert.equal(metrics.undelivered.entries.find((entry) => entry.cardId === "002").lastStatus, "busy");

  assert.equal(metrics.tracker.usesTracker, true);
  assert.equal(metrics.tracker.merged, 3);
  assert.deepEqual(metrics.tracker.missing, ["006"]);
  assert.deepEqual(metrics.tracker.placeholder, ["007"]);
  assert.equal(metrics.tracker.issues.length, 2);
  assert.match(metrics.tracker.issues[0].message, /#006 merged, но tracker не заполнен/);
  assert.match(metrics.tracker.issues[1].message, /#007 merged, tracker «TBD»/);

  assert.equal(metrics.events.files, 1);
  assert.equal(metrics.events.lastType, "card.status_changed");
  assert.equal(metrics.events.lastAt, "2026-12-29T12:00:00.000Z");

  const issues = metricsIssues(metrics);
  assert.equal(issues.length, 5, JSON.stringify(issues));
  assert.ok(issues.some((line) => line.startsWith("WIP 3 > 2")));
  assert.ok(issues.some((line) => line.includes("недоставленных нарядов: 2")));
  assert.ok(issues.some((line) => line.includes("#006")));
  assert.ok(issues.some((line) => line.includes("неизвестным статусом")));

  assert.match(metricsSummary(metrics), /WIP: 3\/2 — ПРЕВЫШЕН/);
  assert.match(metricsSummary(metrics), /tracker: merged 3, без tracker 1, заглушек 1/);
});

await check("только чтение: подсчёт не создаёт и не меняет файлы доски", async () => {
  const root = makeBoard();
  const before = treeSnapshot(root);
  const metrics = computeMetrics({ root, now: NOW });
  assert.ok(metrics);
  assert.equal(treeSnapshot(root), before, "computeMetrics ничего не пишет");
  assert.equal(fs.existsSync(metricsFile(root)), false, "файла метрик ещё нет");
});

await check("writeMetrics/readMetrics: файл .kanban/.metrics.json, атомарно, без .tmp", async () => {
  const root = makeBoard();
  const metrics = computeMetrics({ root, now: NOW });
  writeMetrics(root, metrics);
  const file = metricsFile(root);
  assert.equal(file, path.join(root, ".kanban", ".metrics.json"));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), metrics);
  assert.equal(readMetrics(root).wip.count, 3);
  assert.equal(readMetrics(fs.mkdtempSync(path.join(os.tmpdir(), "kanban-metrics-empty-"))), null);
  assert.deepEqual(fs.readdirSync(path.join(root, ".kanban")).filter((name) => name.includes(".tmp-")), []);
});

await check("tracker: только доска, которая им пользуется; заглушки и отсутствие поля", async () => {
  // Доска без tracker: merged без tracker — не расхождение.
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-tracker-"));
  fs.mkdirSync(path.join(plain, ".kanban", "tasks"), { recursive: true });
  fs.writeFileSync(path.join(plain, ".kanban", "tasks", "001.md"), cardText("001", "merged"));
  const plainMetrics = computeMetrics({ root: plain, now: NOW });
  assert.equal(plainMetrics.tracker.usesTracker, false);
  assert.deepEqual(plainMetrics.tracker.issues, [], "без tracker на доске предупреждений нет");
  assert.deepEqual(metricsIssues(plainMetrics), []);
  assert.equal(boardUsesTracker(plainMetrics.tracker.issues), false);

  assert.equal(trackerValue({ tracker: " ABC-1 " }), "ABC-1");
  assert.equal(trackerValue({}), "");
  assert.equal(isPlaceholderTracker("TBD"), true);
  assert.equal(isPlaceholderTracker("—"), true);
  assert.equal(isPlaceholderTracker("ABC-1"), false);
  assert.equal(isPlaceholderTracker(""), false, "пусто — это «не заполнен», а не заглушка");

  const cards = [
    { id: "010", status: "merged", tracker: "ABC-10" },
    { id: "011", status: "merged" },
    { id: "012", status: "in-progress", tracker: "TBD" },
  ];
  const issues = trackerIssues(cards);
  assert.equal(issues.usesTracker, true);
  assert.deepEqual(issues.missing, ["011"]);
  assert.deepEqual(issues.placeholder, []);
  assert.equal(issues.issues.length, 1, "in-progress с TBD — ещё не merged, не предупреждаем");
});

await check("лимит WIP: board.json maxWip/умолчание 3; --check и CLI", async () => {
  assert.equal(readWipLimit(fs.mkdtempSync(path.join(os.tmpdir(), "kanban-wip-"))), 3);
  const root = makeBoard();
  const file = metricsFile(root);
  const cli = path.join(PROJECT, "bin", "board-metrics.mjs");
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

  // --no-write --json: считает, но файла не создаёт.
  const before = treeSnapshot(root);
  const read = run(["--root", root, "--json", "--no-write"]);
  assert.equal(read.status, 0, read.stderr);
  const parsed = JSON.parse(read.stdout);
  assert.equal(parsed.wip.count, 3);
  assert.equal(parsed.wip.limit, 2);
  assert.equal(parsed.issues.length, 5);
  assert.equal(treeSnapshot(root), before, "--no-write ничего не меняет");
  assert.equal(fs.existsSync(file), false);

  // Обычный запуск: файл метрик записан, сводка в stdout.
  const write = run(["--root", root, "--json"]);
  assert.equal(write.status, 0, write.stderr);
  assert.equal(fs.existsSync(file), true);
  assert.equal(readMetrics(root).wip.count, 3);

  // --check: проблемы → код 1.
  const checkBad = run(["--root", root, "--check"]);
  assert.equal(checkBad.status, 1, checkBad.stdout);
  assert.match(checkBad.stdout, /проблемы:/);

  // Чистая доска → код 0.
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-metrics-clean-"));
  fs.mkdirSync(path.join(clean, ".kanban", "tasks"), { recursive: true });
  fs.writeFileSync(path.join(clean, ".kanban", "tasks", "001.md"), cardText("001", "in-progress", { owner: "sess-a", since: "2026-12-29T11:00:00Z" }));
  const checkOk = run(["--root", clean, "--check", "--json"]);
  assert.equal(checkOk.status, 0, checkOk.stderr);
  assert.deepEqual(JSON.parse(checkOk.stdout).issues, []);
  assert.equal(fs.existsSync(metricsFile(clean)), true, "обычный запуск пишет файл и с --check");

  // Нет доски/каталога карточек → код 3; мусорный аргумент → 2.
  assert.equal(run(["--root", fs.mkdtempSync(path.join(os.tmpdir(), "kanban-noboard-")), "--no-write"]).status, 3);
  assert.equal(run(["--bogus"]).status, 2);
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
