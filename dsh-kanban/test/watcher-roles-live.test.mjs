/**
 * Карта ролей: расхождение с пресетами видно в диагностике, логе и на экране
 * доски (ТЗ §5.4, карточка #098).
 *
 * Интеграционный тест: поднимает настоящий `apply` с временным DSH_HOME и
 * синтетическими логами сессий, смотрит диагностику (`roles-mismatch`),
 * предупреждение в логе и `warnings` в ответе службы доски (`kanbanBoard/read`),
 * из которого их показывает GUI.
 *
 * Запуск: node dsh-kanban/test/watcher-roles-live.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-live-"));
const diagFile = path.join(home, "diag.json");
// Переменные окружения читаются при загрузке index.js и в apply — ставим до импорта.
process.env.DSH_HOME = home;
process.env.DSH_KANBAN_DIAG_PATH = diagFile;
const { apply } = await import("../lib/index.js");
const { presetCacheStats, resetPresetCache } = await import("../lib/watcher-roles.js");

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
    await sleep(20);
  }
  return predicate();
}

function readDiag() {
  try {
    return JSON.parse(fs.readFileSync(diagFile, "utf8"));
  } catch {
    return { events: [] };
  }
}

/** Лог сессии DSH v4 (zstd): заголовок с пресетом и, если надо, события выбора. */
function writeSessionLog(uuid, { preset = "worker", events = [] } = {}) {
  const dir = path.join(home, "sessions", "project", `session-${uuid}`);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [JSON.stringify({ type: "session", version: 4, cwd: "/tmp", agentPreset: preset })];
  events.forEach((agentPreset, index) => {
    lines.push(JSON.stringify({ type: "agent-preset/selected", seq: index + 1, time: 1000 + index, data: { agentPreset } }));
  });
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(lines.join("\n") + "\n")));
}

function makeBoard(cards, roles = null) {
  const board = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-board-"));
  fs.mkdirSync(path.join(board, ".kanban", "tasks"), { recursive: true });
  if (roles) fs.writeFileSync(path.join(board, ".kanban", ".watcher-roles.json"), JSON.stringify(roles));
  for (const [id, status, owner] of cards) {
    fs.writeFileSync(
      path.join(board, ".kanban", "tasks", `${id}.md`),
      ["---", `id: "${id}"`, `title: Задача ${id}`, `status: ${status}`, `owner: "${owner}"`, 'updated: "2026-10-14T15:00:00Z"', "---", ""].join("\n"),
    );
  }
  return board;
}

const WORKER_ID = "44444444-4444-4444-8444-444444444444";

function makeCtx({ board, cwd, cwds = {} }) {
  const handlers = new Map();
  const services = new Map();
  const prompts = [];
  const warns = [];
  return {
    prompts,
    warns,
    services,
    logger: () => ({ info: () => {}, warn: (message) => warns.push(String(message)) }),
    on: (name, handler) => {
      handlers.set(name, handler);
    },
    pick: (name) => handlers.get(name),
    get: (name) => {
      if (name === "sessionQuery") {
        return {
          observeSession: async (sessionId) => ({
            header: { cwd: cwds[sessionId] ?? (sessionId === "session-live" ? cwd : board) },
          }),
        };
      }
      return undefined;
    },
    provide: (key, value) => {
      services.set(key, value);
      return () => services.delete(key);
    },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request);
        return { accepted: true };
      },
    },
    agentPresets: { register: async () => async () => {} },
  };
}

await check("расхождение карты ролей с пресетами: diag, лог и предупреждение на доске", async () => {
  // Сессия в карте роли reviewer на самом деле имеет пресет worker.
  writeSessionLog(WORKER_ID, { preset: "worker" });
  const board = makeBoard([["002", "in-review", "session-55555555-5555-4555-8555-555555555555"]]);
  const ctx = makeCtx({ board, cwd: board });
  apply(ctx, { boards: [board], roles: { reviewer: `session-${WORKER_ID}` }, catchUpMs: 20, debounceMs: 20, roleAuditDelayMs: 10 });
  await waitFor(() => readDiag().events.some((item) => item.step === "roles-mismatch"));

  // 1) Лог сторожа — агрегированная строка.
  assert.ok(
    ctx.warns.some((line) => line.includes("карта ролей расходится с пресетами") && line.includes("досок 1") && line.includes("роль reviewer")),
    `нет предупреждения в логе: ${JSON.stringify(ctx.warns)}`,
  );

  // 2) Диагностика: одно агрегированное событие с пресетом и сессией.
  const event = readDiag().events.find(
    (item) => item.step === "roles-mismatch" && (item.mismatches ?? []).some((m) => m.session === `session-${WORKER_ID}`),
  );
  assert.ok(event, `нет события roles-mismatch: ${JSON.stringify(readDiag().events.map((item) => item.step))}`);
  assert.equal(event.boards, 1, "в событии — число досок с расхождением");
  assert.equal(event.mismatches[0].role, "reviewer");
  assert.equal(event.mismatches[0].session, `session-${WORKER_ID}`);
  assert.equal(event.mismatches[0].preset, "worker");
  assert.equal(event.mismatches[0].expected, "reviewer");
  assert.equal(event.mismatches[0].manual, true, "id задан вручную в строке плагина");

  // 3) Доска (GUI): служба kanbanBoard/read отдаёт предупреждения — их рисует доска.
  const service = ctx.services.get("kanbanBoard");
  assert.ok(service, "служба доски не зарегистрирована");
  const read = await service.read({ sessionId: "session-live" });
  assert.equal(read.ok, true);
  assert.ok(Array.isArray(read.value.warnings), "в ответе доски нет warnings");
  assert.ok(
    read.value.warnings.some((line) => line.includes("роль reviewer") && line.includes("worker")),
    `нет предупреждения на доске: ${JSON.stringify(read.value.warnings)}`,
  );
  ctx.pick("dispose")();
});

await check("карта совпадает с пресетами — предупреждений нет", async () => {
  const id = "66666666-6666-4666-8666-666666666666";
  writeSessionLog(id, { preset: "reviewer" });
  const board = makeBoard([["003", "in-review", "session-55555555-5555-4555-8555-555555555555"]]);
  const ctx = makeCtx({ board, cwd: board });
  apply(ctx, { boards: [board], roles: { reviewer: `session-${id}` }, catchUpMs: 20, debounceMs: 20, roleAuditDelayMs: 10 });
  await sleep(250);
  assert.ok(
    !ctx.warns.some((line) => line.includes("карта ролей расходится с пресетами")),
    `ложное предупреждение: ${JSON.stringify(ctx.warns)}`,
  );
  const service = ctx.services.get("kanbanBoard");
  const read = await service.read({ sessionId: "session-live" });
  assert.deepEqual(read.value.warnings, []);
  ctx.pick("dispose")();
});

await check("две доски с одной картой: одно событие roles-mismatch и одна строка в лог", async () => {
  const id = "77777777-7777-4777-8777-777777777777";
  writeSessionLog(id, { preset: "worker" });
  const boardA = makeBoard([["004", "in-review", "session-55555555-5555-4555-8555-555555555555"]]);
  const boardB = makeBoard([["005", "in-review", "session-55555555-5555-4555-8555-555555555555"]]);
  const ctx = makeCtx({ board: boardA, cwd: boardA });
  apply(ctx, { boards: [boardA, boardB], roles: { reviewer: `session-${id}` }, catchUpMs: 20, debounceMs: 20, roleAuditDelayMs: 10 });
  await waitFor(() => readDiag().events.some((item) => item.step === "roles-mismatch" && item.boards === 2));

  const events = readDiag().events.filter(
    (item) => item.step === "roles-mismatch" && (item.mismatches ?? []).some((m) => m.session === `session-${id}`),
  );
  assert.equal(events.length, 1, `событий roles-mismatch: ${events.length}, а должно быть одно на карту`);
  assert.equal(events[0].boards, 2, "обе доски с одной картой — в одном событии");

  const lines = ctx.warns.filter((line) => line.includes("карта ролей расходится с пресетами") && line.includes(`session-${id}`));
  assert.equal(lines.length, 1, `строк в лог: ${lines.length}, а должна быть одна`);
  ctx.pick("dispose")();
});

await check("разные карты досок: один агрегированный отчёт, а не 44 события", async () => {
  resetPresetCache();
  const idA = "99999999-9999-4999-8999-999999999991";
  const idB = "99999999-9999-4999-8999-999999999992";
  writeSessionLog(idA, { preset: "worker" });
  writeSessionLog(idB, { preset: "worker" });
  const boardA = makeBoard([["010", "in-review", "session-55555555-5555-4555-8555-555555555555"]], { reviewer: `session-${idA}` });
  const boardB = makeBoard([["011", "in-review", "session-55555555-5555-4555-8555-555555555555"]], { reviewer: `session-${idB}` });
  const ctx = makeCtx({ board: boardA, cwd: boardA });
  apply(ctx, { boards: [boardA, boardB], catchUpMs: 20, debounceMs: 20, roleAuditDelayMs: 10 });
  await waitFor(() =>
    readDiag().events.some(
      (item) => item.step === "roles-mismatch" && (item.mismatches ?? []).some((m) => m.session === `session-${idA}`) &&
        (item.mismatches ?? []).some((m) => m.session === `session-${idB}`),
    ),
  );

  const events = readDiag().events.filter(
    (item) => item.step === "roles-mismatch" && (item.mismatches ?? []).some((m) => [`session-${idA}`, `session-${idB}`].includes(m.session)),
  );
  assert.equal(events.length, 1, "разные карты агрегируются в одно событие");
  assert.equal(events[0].boards, 2);
  assert.equal(events[0].total, 2, "две позиции (разные сессии)");

  const lines = ctx.warns.filter((line) => line.includes("карта ролей расходится с пресетами"));
  assert.equal(lines.length, 1, "одна строка в лог на аудит");
  assert.match(lines[0], /досок 2/);
  ctx.pick("dispose")();
});

await check("разные карты с общими сессиями: каждый лог читается один раз на процесс", async () => {
  resetPresetCache();
  const idA = "acacacac-acac-4cac-8cac-acacacacac01";
  const idB = "acacacac-acac-4cac-8cac-acacacacac02";
  const idC = "acacacac-acac-4cac-8cac-acacacacac03";
  writeSessionLog(idA, { preset: "worker" });
  writeSessionLog(idB, { preset: "worker" });
  writeSessionLog(idC, { preset: "verifier" });
  const boardA = makeBoard([], { worker: `session-${idA}`, reviewer: `session-${idB}` });
  const boardB = makeBoard([], { reviewer: `session-${idB}`, verifier: `session-${idC}` });
  const ctx = makeCtx({ board: boardA, cwd: boardA });
  apply(ctx, { boards: [boardA, boardB], catchUpMs: 20, debounceMs: 20, roleAuditDelayMs: 10 });
  await waitFor(() => readDiag().events.some((item) => item.step === "roles-mismatch" && item.boards === 2));
  // 3 уникальные сессии в двух разных картах — 3 чтения лога, а не 5 (по карте).
  assert.equal(presetCacheStats().reads, 3, "каждый лог читается один раз, даже если он в разных картах");
  ctx.pick("dispose")();
});

await check("apply не читает логи сессий: сверка отложена, доска проверяется по требованию", async () => {
  resetPresetCache();
  const id = "abababab-abab-4bab-8bab-abababababab";
  writeSessionLog(id, { preset: "worker" });
  // Пустая доска: нет доставок, которые по правилу тоже сверяют карту ролей.
  const board = makeBoard([]);
  const ctx = makeCtx({ board, cwd: board });
  apply(ctx, { boards: [board], roles: { reviewer: `session-${id}` }, catchUpMs: 20, debounceMs: 20, roleAuditDelayMs: 60000 });
  assert.equal(presetCacheStats().reads, 0, "apply синхронно не читает логи сессий");
  await sleep(250);
  assert.equal(presetCacheStats().reads, 0, "отложенный аудит (60 с) логи не читает, доска не показана");

  // Доска показана — сверка по требованию, только для неё.
  const service = ctx.services.get("kanbanBoard");
  const read = await service.read({ sessionId: "session-live" });
  assert.ok(presetCacheStats().reads >= 1, "по запросу доски сверка должна прочитать лог");
  assert.ok(read.value.warnings.some((line) => line.includes("роль reviewer")), "предупреждение должно дойти до доски");
  ctx.pick("dispose")();
});

await check("доска сессии с cwd в worktree: корень доски резолвится, предупреждение видно", async () => {
  const id = "88888888-8888-4888-8888-888888888888";
  writeSessionLog(id, { preset: "worker" });
  const board = makeBoard([["006", "in-review", "session-55555555-5555-4555-8555-555555555555"]]);
  const worktree = path.join(board, "worktrees", "006");
  fs.mkdirSync(worktree, { recursive: true });
  const ctx = makeCtx({ board, cwd: worktree, cwds: { "session-worktree": worktree } });
  apply(ctx, { boards: [board], roles: { reviewer: `session-${id}` }, catchUpMs: 20, debounceMs: 20, roleAuditDelayMs: 60000 });
  await sleep(200);

  const service = ctx.services.get("kanbanBoard");
  const read = await service.read({ sessionId: "session-worktree" });
  assert.equal(read.ok, true);
  assert.ok(
    read.value.warnings.some((line) => line.includes("роль reviewer") && line.includes("worker")),
    `сессия с cwd в worktree не получила предупреждений: ${JSON.stringify(read.value.warnings)}`,
  );
  ctx.pick("dispose")();
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
