/**
 * Внешний API доски по loopback-HTTP (ТЗ §5.7, карточка #101).
 *
 * Проверяем: read-only GET (`/health`, `/metrics`, `/cards`, `/events`,
 * `/validate`) не пишут в доску; `/metrics` совпадает с `computeMetrics`;
 * POST `/move` и `/commit` запускают скрипты доски и идемпотентны по
 * `requestId` (повтор не запускает скрипт второй раз, ответ тот же, и
 * идемпотентность переживает перезапуск сервера); коды ошибок; только loopback;
 * включение сервера строкой плагина (`api: { enabled, port: 0 }`) и остановка
 * по dispose; сторож пишет `.kanban/.metrics.json`.
 *
 * Запуск: node dsh-kanban/test/api.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApiServer, validateBoard } from "../lib/api-server.js";
import { appendEvent } from "../lib/events.js";
import { computeMetrics } from "../lib/metrics.js";
import { readBoardCards } from "../lib/board-cards.js";
import { isPlaceholderTracker, trackerIssues } from "../lib/tracker.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-api-home-"));
const diagFile = path.join(home, "diag.json");
const board = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-api-board-"));
fs.mkdirSync(path.join(board, ".kanban", "tasks"), { recursive: true });
// Переменные окружения — до загрузки index.js (он читает путь диагностики при импорте).
process.env.DSH_HOME = home;
process.env.DSH_KANBAN_DIAG_PATH = diagFile;
const { apply } = await import("../lib/index.js");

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return true;
    await sleep(15);
  }
  return predicate();
}

const NOW = Date.parse("2026-12-29T12:00:00Z");

function cardText(id, status, extra = {}) {
  const fields = [
    `id: "${id}"`,
    `title: Задача ${id}`,
    `status: ${status}`,
    `owner: "${extra.owner ?? ""}"`,
    `role: "${extra.role ?? ""}"`,
    `spec: "${extra.spec ?? ""}"`,
    `since: "${extra.since ?? ""}"`,
    `updated: "${extra.updated ?? "2026-12-29T00:00:00Z"}"`,
  ];
  if (extra.tracker !== undefined) fields.push(`tracker: "${extra.tracker}"`);
  return ["---", ...fields, "---", ""].join("\n");
}

function makeBoard(id = "board") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `kanban-api-${id}-`));
  fs.mkdirSync(path.join(root, ".kanban", "tasks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".kanban", "board.json"), JSON.stringify({ minTodo: 1, maxWip: 2 }));
  const write = (name, text) => fs.writeFileSync(path.join(root, ".kanban", "tasks", name), text);
  write("001.md", cardText("001", "in-progress", { owner: "sess-a", role: "worker", since: "2026-12-28T00:00:00Z" }));
  write("002.md", cardText("002", "in-review", { owner: "sess-a", since: "2026-12-29T00:00:00Z", tracker: "ABC-2" }));
  write("003.md", cardText("003", "merged", { owner: "sess-a" }));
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

async function request(base, method, pathname, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`${base}${pathname}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

await check("read-only API: health/metrics/cards/events/validate читают доску, но не пишут", async () => {
  const root = makeBoard();
  const calls = [];
  const api = createApiServer({
    boards: [root],
    runScript: async (...args) => {
      calls.push(args);
      return { ok: true, code: 0, stdout: "ok", stderr: "" };
    },
  });
  const address = await api.listen(0);
  assert.equal(address.address, "127.0.0.1", "API слушает только loopback");
  const base = `http://127.0.0.1:${address.port}`;
  const before = treeSnapshot(root);

  const health = await request(base, "GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.deepEqual(health.json.boards, [root]);

  const metricsRes = await request(base, "GET", "/metrics");
  assert.equal(metricsRes.status, 200);
  const expected = computeMetrics({ root });
  assert.equal(metricsRes.json.cards.total, expected.cards.total);
  assert.equal(metricsRes.json.wip.count, expected.wip.count);
  assert.equal(metricsRes.json.undelivered.count, expected.undelivered.count);
  assert.equal(metricsRes.json.tracker.usesTracker, true);
  assert.ok(Array.isArray(metricsRes.json.issues), "у /metrics есть issues");

  const cardsRes = await request(base, "GET", "/cards");
  assert.equal(cardsRes.status, 200);
  assert.deepEqual(cardsRes.json.cards.map((card) => card.id), ["001", "002", "003"]);
  const card002 = cardsRes.json.cards.find((card) => card.id === "002");
  assert.equal(card002.status, "in-review");
  assert.equal(card002.tracker, "ABC-2");
  assert.equal(card002.source, "board");

  const eventsRes = await request(base, "GET", "/events?limit=1");
  assert.equal(eventsRes.status, 200);
  assert.equal(eventsRes.json.events.length, 1);
  assert.equal(eventsRes.json.events[0].type, "card.status_changed");

  const validate = await request(base, "GET", "/validate");
  assert.equal(validate.status, 200);
  assert.equal(validate.json.ok, true);
  assert.deepEqual(validate.json.problems, []);
  assert.equal(validate.json.warnings.length, 1, "merged без tracker — предупреждение");
  assert.match(validate.json.warnings[0].message, /#003/);
  assert.equal(trackerIssues(readBoardCards(root)).missing[0], "003");
  assert.equal(isPlaceholderTracker("TBD"), true);

  // Внешний read не пишет в доску: ни метрик, ни событий, ни карточек.
  assert.equal(treeSnapshot(root), before, "GET-запросы изменили доску");
  assert.equal(calls.length, 0, "read-запросы не должны запускать скрипты");

  // Ошибки маршрутов/методов.
  assert.equal((await request(base, "POST", "/metrics", { requestId: "x" })).status, 405);
  assert.equal((await request(base, "POST", "/events", { requestId: "x" })).status, 405);
  assert.equal((await request(base, "GET", "/move")).status, 405);
  assert.equal((await request(base, "GET", "/nope")).status, 404);
  assert.equal((await request(base, "GET", `/metrics?board=${encodeURIComponent("/нет/такой")}`)).status, 404);
  await api.close();
});

await check("validate: неизвестный статус, дубль карточки и предупреждения tracker", async () => {
  const root = makeBoard("validate");
  fs.writeFileSync(path.join(root, ".kanban", "tasks", "004.md"), cardText("004", "weird"));
  // Дубль id: второй файл с тем же id в front matter.
  fs.writeFileSync(path.join(root, ".kanban", "tasks", "005.md"), cardText("002", "todo"));
  fs.writeFileSync(path.join(root, ".kanban", "tasks", "006.md"), cardText("006", "merged", { tracker: "TBD" }));
  const report = validateBoard(root);
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((item) => item.code === "unknown_status" && item.card === "004"));
  assert.ok(report.problems.some((item) => item.code === "duplicate_card" && item.card === "002"));
  assert.ok(report.warnings.some((item) => item.code === "tracker_missing" && item.card === "003"));
  assert.ok(report.warnings.some((item) => item.code === "tracker_placeholder" && item.card === "006"));
});

await check("POST /move: скрипт доски, аргументы, идемпотентность по requestId и после перезапуска", async () => {
  const root = makeBoard("move");
  const calls = [];
  const replies = [];
  const api = createApiServer({
    boards: [root],
    runScript: async (boardRoot, name, args) => {
      calls.push({ boardRoot, name, args });
      return replies.shift() ?? { ok: true, code: 0, stdout: "задача 001 → in-progress", stderr: "" };
    },
  });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;

  const missingRequest = await request(base, "POST", "/move", { id: "001", status: "in-progress" });
  assert.equal(missingRequest.status, 400);
  assert.equal(missingRequest.json.error, "requestId_required");

  const badBody = await request(base, "POST", "/move", { id: "001", requestId: "req-bad" });
  assert.equal(badBody.status, 400);
  assert.equal(badBody.json.error, "bad_request");

  const first = await request(base, "POST", "/move", {
    id: "001",
    status: "in-progress",
    owner: "sess-a",
    role: "worker",
    note: "взял",
    tokens: "auto",
    force: true,
    noCommit: true,
    noBoard: true,
    requestId: "req-1",
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.kind, "move");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].boardRoot, root);
  assert.equal(calls[0].name, "task-move");
  assert.deepEqual(calls[0].args, [
    "001",
    "in-progress",
    "--owner",
    "sess-a",
    "--role",
    "worker",
    "--note",
    "взял",
    "--tokens",
    "auto",
    "--force",
    "--no-commit",
    "--no-board",
  ]);

  // Повтор с тем же requestId (даже с другим телом) — тот же ответ, скрипт не зовётся.
  const replay = await request(base, "POST", "/move", { id: "999", status: "dropped", requestId: "req-1" });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.json, first.json);
  assert.equal(calls.length, 1, "повтор requestId не должен запускать скрипт");
  assert.equal(replay.headers.get("idempotency-replayed"), "1");

  // Новый requestId — новая попытка.
  const second = await request(base, "POST", "/move", { id: "002", status: "testing", requestId: "req-2" });
  assert.equal(second.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ["002", "testing"]);

  // idempotency-key заголовком тоже работает.
  const viaHeader = await request(base, "POST", "/move", { id: "003", status: "testing" }, { "Idempotency-Key": "req-3" });
  assert.equal(viaHeader.status, 200);
  assert.equal(calls.length, 3);

  // Идемпотентность переживает перезапуск сервера (файл .kanban/.api-requests.json).
  await api.close();
  const calls2 = [];
  const api2 = createApiServer({
    boards: [root],
    runScript: async (...args) => {
      calls2.push(args);
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  const { port: port2 } = await api2.listen(0);
  const replayAfterRestart = await request(`http://127.0.0.1:${port2}`, "POST", "/move", { id: "001", status: "in-progress", requestId: "req-1" });
  assert.equal(replayAfterRestart.status, 200);
  assert.equal(replayAfterRestart.json.kind, "move");
  assert.equal(calls2.length, 0, "после перезапуска повтор requestId не должен запускать скрипт");
  await api2.close();
});

await check("POST /move: коды скрипта доски → HTTP, без идемпотентного кэша при ошибке аргументов", async () => {
  const root = makeBoard("codes");
  const replies = [
    { ok: false, code: 3, stdout: "", stderr: "недопустимый переход: todo → merged" },
    { ok: false, code: 2, stdout: "", stderr: "неизвестная опция" },
    { ok: false, code: 1, stdout: "", stderr: "карточка не найдена" },
    { ok: false, code: "missing", missing: true, stdout: "", stderr: "" },
  ];
  const calls = [];
  const api = createApiServer({
    boards: [root],
    runScript: async (...args) => {
      calls.push(args);
      return replies.shift();
    },
  });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;

  const conflict = await request(base, "POST", "/move", { id: "001", status: "merged", requestId: "c-1" });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error, "conflict");
  assert.match(conflict.text, /недопустимый переход/);

  const bad = await request(base, "POST", "/move", { id: "001", status: "x", requestId: "c-2" });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, "bad_request");

  const failed = await request(base, "POST", "/move", { id: "001", status: "in-progress", requestId: "c-3" });
  assert.equal(failed.status, 422);
  assert.equal(failed.json.error, "script_failed");

  const missing = await request(base, "POST", "/move", { id: "001", status: "in-progress", requestId: "c-4" });
  assert.equal(missing.status, 500);
  assert.equal(missing.json.error, "script_missing");
  assert.equal(calls.length, 4);
  await api.close();
});

await check("параллельные POST с одним requestId: скрипт один раз, оба получают один ответ", async () => {
  const root = makeBoard("parallel");
  let calls = 0;
  const api = createApiServer({
    boards: [root],
    runScript: async () => {
      calls += 1;
      await sleep(120);
      return { ok: true, code: 0, stdout: "ok", stderr: "" };
    },
  });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const [first, second] = await Promise.all([
    request(base, "POST", "/move", { id: "001", status: "in-progress", requestId: "same" }),
    request(base, "POST", "/move", { id: "001", status: "in-progress", requestId: "same" }),
  ]);
  assert.equal(first.status, 200, first.text);
  assert.equal(second.status, 200, second.text);
  assert.equal(calls, 1, `скрипт должен запуститься один раз, а запустился ${calls}`);
  assert.deepEqual(first.json, second.json, "оба получают один и тот же ответ");
  const replayed = [first.headers.get("idempotency-replayed"), second.headers.get("idempotency-replayed")].filter(Boolean);
  assert.equal(replayed.length, 1, "один ответ — повтор (Idempotency-Replayed), другой — исполнитель");

  // И следующий повтор после завершения — из кэша, без запуска.
  const third = await request(base, "POST", "/move", { id: "001", status: "in-progress", requestId: "same" });
  assert.equal(third.status, 200);
  assert.equal(calls, 1);
  await api.close();
});

await check("pending-пометка requestId: чужой/упавший запуск — 409, протухшая — можно", async () => {
  const root = makeBoard("pending");
  const calls = [];
  const api = createApiServer({
    boards: [root],
    runScript: async (...args) => {
      calls.push(args);
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const store = path.join(root, ".kanban", ".api-requests.json");

  // Свежая пометка «выполняется» (другой процесс/упавший запуск).
  fs.writeFileSync(store, JSON.stringify({ "req-p": { ts: Date.now(), method: "/move", pending: true } }));
  const busy = await request(base, "POST", "/move", { id: "001", status: "in-progress", requestId: "req-p" });
  assert.equal(busy.status, 409, busy.text);
  assert.equal(busy.json.error, "request_in_progress");
  assert.equal(calls.length, 0, "при чужой пометке скрипт не запускается");

  // Протухшая пометка (сбой был давно) — запрос выполняется и заменяет её ответом.
  fs.writeFileSync(store, JSON.stringify({ "req-p": { ts: Date.now() - 20 * 60 * 1000, method: "/move", pending: true } }));
  const ok = await request(base, "POST", "/move", { id: "001", status: "in-progress", requestId: "req-p" });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(calls.length, 1);
  const entry = JSON.parse(fs.readFileSync(store, "utf8"))["req-p"];
  assert.equal(entry.pending, undefined, "после выполнения пометка заменена ответом");
  assert.equal(entry.status, 200);
  // Параллельный дубль теперь получает сохранённый ответ, а не 409.
  const replay = await request(base, "POST", "/move", { id: "001", status: "in-progress", requestId: "req-p" });
  assert.equal(replay.status, 200);
  assert.equal(calls.length, 1);
  await api.close();
});

await check("большое тело: 413 too_large (а не обрыв соединения) для /move и /validate", async () => {
  const root = makeBoard("too-large");
  const calls = [];
  const api = createApiServer({
    boards: [root],
    runScript: async (...args) => {
      calls.push(args);
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
  });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;

  // Большое тело: ответ 413 должен дойти (раньше сокет закрывался и клиент
  // получал ECONNRESET).
  const big = "x".repeat(300 * 1024);
  const moveRes = await request(base, "POST", "/move", { board: root, id: "004", status: "todo", requestId: "e3", note: big });
  assert.equal(moveRes.status, 413, `ожидался 413, получено ${moveRes.status}: ${moveRes.text.slice(0, 120)}`);
  assert.equal(moveRes.json?.error, "too_large");
  assert.equal(calls.length, 0, "слишком большой запрос не должен запускать скрипт доски");

  const validateRes = await request(base, "POST", "/validate", { board: root, pad: big });
  assert.equal(validateRes.status, 413, `ожидался 413, получено ${validateRes.status}`);
  assert.equal(validateRes.json?.error, "too_large");

  // Тело у предела обрабатывается как обычно (предел — 256 КБ).
  const nearLimit = await request(base, "POST", "/validate", { board: root, pad: "y".repeat(250 * 1024) });
  assert.equal(nearLimit.status, 200, nearLimit.text.slice(0, 120));

  // Сервер после 413 жив и обслуживает следующие запросы.
  const health = await request(base, "GET", "/health");
  assert.equal(health.status, 200);
  await api.close();
});

await check("POST /commit: аргументы task-commit, идемпотентность; POST /validate", async () => {
  const root = makeBoard("commit");
  const calls = [];
  const api = createApiServer({
    boards: [root],
    runScript: async (boardRoot, name, args) => {
      calls.push({ boardRoot, name, args });
      return { ok: true, code: 0, stdout: "слито", stderr: "" };
    },
  });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const commit = await request(base, "POST", "/commit", { id: "002", message: "fix: x", branch: "task/002", reason: "нет ветки", noMerge: true, dryRun: true, requestId: "cm-1" });
  assert.equal(commit.status, 200, commit.text);
  assert.equal(calls[0].name, "task-commit");
  assert.deepEqual(calls[0].args, ["002", "--message", "fix: x", "--branch", "task/002", "--reason", "нет ветки", "--no-merge", "--dry-run"]);
  const replay = await request(base, "POST", "/commit", { id: "002", requestId: "cm-1" });
  assert.equal(replay.status, 200);
  assert.equal(calls.length, 1);

  // POST /validate: тело с board; доска читается, ничего не пишется.
  const before = treeSnapshot(root);
  const validation = await request(base, "POST", "/validate", { board: root });
  assert.equal(validation.status, 200);
  assert.equal(validation.json.ok, true);
  assert.equal(treeSnapshot(root), before);
  assert.equal(calls.length, 1, "validate не запускает скрипты доски");
  await api.close();
});

await check("API включается строкой плагина: сторож слушает loopback, пишет метрики и гаснет по dispose", async () => {
  const root = makeBoard("live");
  const handlers = new Map();
  const prompts = [];
  const ctx = {
    logger: () => ({ info: () => {}, warn: () => {} }),
    on: (name, handler) => {
      handlers.set(name, handler);
    },
    pick: (name) => handlers.get(name),
    get: () => undefined,
    provide: () => () => {},
    sessionController: {
      prompt: async (request) => {
        prompts.push(request);
        return { accepted: true };
      },
    },
    agentPresets: { register: async () => async () => {} },
  };
  apply(ctx, { boards: [root], catchUpMs: 10, debounceMs: 10, api: { enabled: true, port: 0 } });
  assert.ok(await waitFor(() => fs.existsSync(diagFile) && (JSON.parse(fs.readFileSync(diagFile, "utf8")).events ?? []).some((item) => item.step === "api-start")), "API не поднялся");
  const diag = JSON.parse(fs.readFileSync(diagFile, "utf8"));
  const started = diag.events.filter((item) => item.step === "api-start").pop();
  assert.equal(started.host, "127.0.0.1");
  assert.ok(started.port > 0);
  const base = `http://127.0.0.1:${started.port}`;

  const health = await request(base, "GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.deepEqual(health.json.boards, [root]);

  // Файл метрик сторож пишет сам (файлы обязательны, HTTP — нет).
  assert.ok(await waitFor(() => fs.existsSync(path.join(root, ".kanban", ".metrics.json"))), "сторож не записал .metrics.json");
  const metrics = JSON.parse(fs.readFileSync(path.join(root, ".kanban", ".metrics.json"), "utf8"));
  assert.equal(metrics.cards?.total, 3);
  assert.equal(metrics.wip?.count, 2);
  const live = await request(base, "GET", "/metrics");
  assert.equal(live.status, 200);
  assert.equal(live.json.cards.total, 3);

  ctx.pick("dispose")();
  await sleep(100);
  let closed = false;
  try {
    await request(base, "GET", "/health");
  } catch {
    closed = true;
  }
  assert.equal(closed, true, "после dispose API должен быть закрыт");
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
