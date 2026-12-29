/**
 * Доставка нарядов: `agent-busy` → ретрай с backoff → файловая очередь →
 * видимый статус (карточка #099, ТЗ §5.4/§12).
 *
 * Интеграционный тест на живом стороже (`apply`) с поддельным
 * `sessionController.prompt`, который отвечает по сценарию: busy, сбой,
 * permanent, успех. Проверяем:
 *   - agent-busy не считается сбоем: наряд повторяется и доходит;
 *   - после исчерпания ретраев наряд остаётся в файловой очереди
 *     (`.watcher-pending.json`) с причиной/классом/числом попыток/временем;
 *   - тик очереди повторяет наряд, когда наступил `nextAttemptAt`, и не трогает
 *     устаревший наряд (карточка уехала дальше);
 *   - статус виден: диагностика (`prompt-busy`, `deliver-retry`,
 *     `delivery-queued`, `delivered`, `queue-stale`), предупреждение на доске
 *     (`kanbanBoard/read` → warnings) и строка в логе;
 *   - permanent-ошибка не ретраится и снимается из очереди.
 *
 * Запуск: node dsh-kanban/test/delivery-queue.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-delivery-queue-"));
const diagFile = path.join(home, "diag.json");
// Переменные окружения читаются при загрузке index.js — ставим до импорта.
process.env.DSH_HOME = home;
process.env.DSH_KANBAN_DIAG_PATH = diagFile;
const { apply } = await import("../lib/index.js");
const { readEvents } = await import("../lib/events.js");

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

const REVIEWER = "session-8cce3644-b81e-4783-8ee2-04d8c0d0569e";
const OWNER = "session-6af8ff46-f3e7-4640-8a2d-045543fbc030";

function makeBoard(cards) {
  const board = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-delivery-queue-board-"));
  fs.mkdirSync(path.join(board, ".kanban", "tasks"), { recursive: true });
  for (const [id, status, owner] of cards) {
    fs.writeFileSync(
      path.join(board, ".kanban", "tasks", `${id}.md`),
      ["---", `id: "${id}"`, `title: Задача ${id}`, `status: ${status}`, `owner: "${owner ?? ""}"`, 'updated: "2026-10-14T15:00:00Z"', "---", ""].join("\n"),
    );
  }
  return board;
}

function writeCard(board, id, status, owner = OWNER, updated = "2026-10-14T15:00:00Z") {
  fs.writeFileSync(
    path.join(board, ".kanban", "tasks", `${id}.md`),
    ["---", `id: "${id}"`, `title: Задача ${id}`, `status: ${status}`, `owner: "${owner}"`, `updated: "${updated}"`, "---", ""].join("\n"),
  );
}

function pendingFile(board) {
  return path.join(board, ".kanban", ".watcher-pending.json");
}

function pendingEntries(board) {
  const file = pendingFile(board);
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function deliveredKeys(board) {
  const file = path.join(board, ".kanban", ".watcher-state.json");
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  return Object.keys(parsed && typeof parsed.keys === "object" && parsed.keys !== null ? parsed.keys : parsed);
}

function readDiag() {
  try {
    return JSON.parse(fs.readFileSync(diagFile, "utf8"));
  } catch {
    return { events: [] };
  }
}

function diagSteps(step) {
  return (readDiag().events ?? []).filter((item) => item.step === step);
}

/**
 * Поддельный контекст: prompt отвечает по сценарию.
 * `replies` — массив `"ok"|"busy"|"permanent"|"fail"` (или функция `(index) => reply`).
 */
function makeCtx({ board, replies = [] } = {}) {
  const calls = [];
  const warns = [];
  const infos = [];
  const handlers = new Map();
  const services = new Map();
  const ctx = {
    calls,
    warns,
    infos,
    services,
    logger: () => ({ info: (message) => infos.push(String(message)), warn: (message) => warns.push(String(message)) }),
    on: (name, handler) => {
      handlers.set(name, handler);
    },
    pick: (name) => handlers.get(name),
    get: (name) =>
      name === "sessionQuery"
        ? { observeSession: async () => ({ header: { cwd: board } }) }
        : undefined,
    provide: (key, value) => {
      services.set(key, value);
      return () => services.delete(key);
    },
    sessionController: {
      prompt: async (request) => {
        const index = calls.length;
        calls.push(request);
        const reply =
          typeof replies === "function"
            ? replies(index, request)
            : typeof replies === "string"
              ? replies
              : replies[index] ?? "ok";
        if (reply === "ok") return { accepted: true };
        if (reply === "busy") throw Object.assign(new Error("agent busy, try later"), { code: "session/agent-busy" });
        if (reply === "permanent") throw Object.assign(new Error("session/not-found: сессия удалена"), { code: "session/not-found" });
        throw new Error("boom: сеть недоступна");
      },
    },
    agentPresets: { register: async () => async () => {} },
  };
  return ctx;
}

const base = { catchUpMs: 10, debounceMs: 10, deliveryBackoffMs: 20, deliveryBackoffMaxMs: 100 };

await check("agent-busy: наряд повторяется с backoff и доходит (не сбой и не permanent)", async () => {
  const board = makeBoard([["060", "in-review", OWNER]]);
  const ctx = makeCtx({ board, replies: ["busy", "busy", "ok"] });
  apply(ctx, { boards: [board], roles: { reviewer: REVIEWER }, ...base, deliveryRetries: 3 });
  assert.ok(await waitFor(() => ctx.calls.length >= 3), `наряд не повторялся: попыток ${ctx.calls.length}`);
  assert.ok(await waitFor(() => deliveredKeys(board).some((key) => key.startsWith("060:in-review:"))), "наряд не доставлен");

  assert.equal(ctx.calls.length, 3, "должны быть 2 ретрая после busy и успешная третья попытка");
  assert.ok(ctx.calls.every((call) => call.sessionId === REVIEWER), "наряд ушёл не той сессии");
  assert.ok(ctx.calls.every((call) => call.mode === "queue"), "наряд должен идти в очередь сессии");

  assert.deepEqual(pendingEntries(board), {}, "доставленный наряд остался в файловой очереди");
  assert.equal(diagSteps("prompt-busy").length, 2, "busy должен быть отдельным событием prompt-busy");
  assert.equal(diagSteps("deliver-retry").length, 2, "ретраи должны быть видны в диагностике");
  assert.equal(diagSteps("deliver-permanent-failed").length, 0, "busy не должен считаться permanent");
  assert.equal(diagSteps("delivered").length, 1);
  assert.ok(ctx.infos.some((line) => /agent-busy/.test(line)), `в логе нет упоминания занятости: ${JSON.stringify(ctx.infos)}`);

  // Журнал событий доски (#101): busy и доставка видны внешнему потребителю.
  const types = readEvents(board).map((event) => event.type);
  assert.equal(types.filter((type) => type === "deliver.busy").length, 2, "два busy — два события deliver.busy");
  const delivered = readEvents(board, { type: "deliver.delivered" });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].card, "060");
  assert.equal(delivered[0].attempts, 3);
  assert.equal(delivered[0].session, REVIEWER);
  ctx.pick("dispose")();
});

await check("busy: после ретраев наряд уходит в файловую очередь с причиной и попытками", async () => {
  const board = makeBoard([["061", "in-review", OWNER]]);
  const ctx = makeCtx({ board, replies: "busy" });
  apply(ctx, {
    boards: [board],
    roles: { reviewer: REVIEWER },
    ...base,
    deliveryRetries: 1,
    deliveryBackoffMs: 40,
    deliveryBackoffMaxMs: 40,
    deliveryRetryTickMs: 60_000,
  });
  assert.ok(
    await waitFor(() => Object.values(pendingEntries(board)).some((item) => Number(item.attempts ?? 0) >= 2)),
    "pending не появился после двух попыток",
  );
  const [key, entry] = Object.entries(pendingEntries(board))[0];
  assert.match(key, /^061:in-review:/);
  assert.equal(entry.kind, "review", "вид наряда — review (переход в in-review)");
  assert.equal(entry.sessionId, REVIEWER);
  assert.equal(entry.attempts, 2, "две попытки внутри доставки (1 + один ретрай)");
  assert.equal(entry.lastStatus, "busy", "класс ошибки сохранён в очереди");
  assert.match(String(entry.lastError), /agent busy/);
  assert.ok(entry.nextAttemptAt, "у наряда в очереди должно быть время следующей попытки");
  assert.ok(Date.parse(entry.nextAttemptAt) > Date.parse(entry.lastAttemptAt), "nextAttemptAt должен быть в будущем относительно попытки");
  assert.deepEqual(deliveredKeys(board), [], "недоставленный наряд нельзя помечать доставленным");

  const queued = diagSteps("delivery-queued");
  assert.ok(queued.some((item) => item.key === key && item.kind === "busy" && item.attempts === 2), `нет события delivery-queued: ${JSON.stringify(queued)}`);
  assert.ok(ctx.warns.some((line) => line.includes("файловой очереди") && line.includes("agent-busy")), `нет строки про очередь в логе: ${JSON.stringify(ctx.warns)}`);

  // Видимый статус на доске: очередь нарядов приходит в warnings (их рисует GUI).
  const service = ctx.services.get("kanbanBoard");
  assert.ok(service, "служба доски не зарегистрирована");
  const read = await service.read({ sessionId: "session-live" });
  assert.equal(read.ok, true);
  assert.ok(
    (read.value.warnings ?? []).some((line) => line.includes("файловая очередь нарядов") && line.includes("busy")),
    `очередь не видна на доске: ${JSON.stringify(read.value.warnings)}`,
  );
  ctx.pick("dispose")();
});

await check("тик файловой очереди повторяет наряд, когда наступил nextAttemptAt, и наряд доходит", async () => {
  const board = makeBoard([["062", "in-review", OWNER]]);
  const ctx = makeCtx({ board, replies: ["busy", "busy", "ok"] });
  apply(ctx, {
    boards: [board],
    roles: { reviewer: REVIEWER },
    ...base,
    deliveryRetries: 1,
    deliveryBackoffMs: 25,
    deliveryBackoffMaxMs: 25,
    deliveryRetryTickMs: 15,
  });
  assert.ok(await waitFor(() => ctx.calls.length >= 3), `очередь не доставила наряд: попыток ${ctx.calls.length}`);
  assert.ok(await waitFor(() => deliveredKeys(board).some((key) => key.startsWith("062:in-review:"))), "наряд не доставлен из очереди");
  assert.ok(await waitFor(() => Object.keys(pendingEntries(board)).length === 0), "доставленный наряд остался в очереди");
  assert.equal(ctx.calls.length, 3, "2 попытки внутри доставки + 1 из очереди, без дублей");
  assert.ok(diagSteps("queue-tick").length > 0, "тик очереди не отразился в диагностике");
  assert.ok(diagSteps("delivered").some((item) => item.fromQueue === true), "доставка из очереди не видна в диагностике");
  ctx.pick("dispose")();
});

await check("прочая ошибка (fail): ретраи с backoff, затем очередь с классом failed", async () => {
  const board = makeBoard([["063", "in-review", OWNER]]);
  const ctx = makeCtx({ board, replies: "fail" });
  apply(ctx, {
    boards: [board],
    roles: { reviewer: REVIEWER },
    ...base,
    deliveryRetries: 1,
    deliveryBackoffMs: 20,
    deliveryBackoffMaxMs: 20,
    deliveryRetryTickMs: 60_000,
  });
  assert.ok(
    await waitFor(() => Object.values(pendingEntries(board)).some((item) => Number(item.attempts ?? 0) >= 2)),
    "pending не появился после двух попыток",
  );
  const entry = Object.values(pendingEntries(board))[0];
  assert.equal(entry.lastStatus, "failed");
  assert.equal(entry.attempts, 2);
  assert.match(String(entry.lastError), /boom/);
  assert.ok(diagSteps("prompt-failed").length >= 2, "ошибка должна быть видна в диагностике");
  assert.ok(diagSteps("prompt-busy").length === 0, "обычная ошибка не должна выдаваться за busy");
  assert.deepEqual(diagSteps("deliver-permanent-failed"), [], "временная ошибка не должна сниматься как permanent");
  assert.equal(ctx.calls.length, 2, "две попытки внутри доставки");
  ctx.pick("dispose")();
});

await check("permanent-ошибка не ретраится и снимается из очереди", async () => {
  const board = makeBoard([["064", "in-review", OWNER]]);
  const ctx = makeCtx({ board, replies: "permanent" });
  apply(ctx, {
    boards: [board],
    roles: { reviewer: REVIEWER },
    ...base,
    deliveryRetries: 3,
    deliveryRetryTickMs: 20,
  });
  assert.ok(await waitFor(() => diagSteps("deliver-permanent-failed").length > 0), "permanent-ошибка не видна в диагностике");
  await sleep(80);
  assert.equal(ctx.calls.length, 1, "permanent-ошибка не должна ретраиться");
  assert.deepEqual(pendingEntries(board), {}, "permanent-ошибка не должна оседать в очереди");
  assert.deepEqual(deliveredKeys(board), []);
  assert.ok(ctx.warns.some((line) => line.includes("снят")), `в логе нет сообщения о снятии наряда: ${JSON.stringify(ctx.warns)}`);
  assert.equal(readEvents(board, { type: "deliver.permanent_failed" }).length, 1, "permanent — событие deliver.permanent_failed");
  ctx.pick("dispose")();
});

await check("недобор todo (refill): agent-busy повторяется, а не снимается как устаревший", async () => {
  const board = makeBoard([]);
  fs.writeFileSync(path.join(board, ".kanban", "board.json"), JSON.stringify({ minTodo: 2 }));
  const dispatcher = "session-7dbdef63-0057-48bf-963d-72485720b862";
  const ctx = makeCtx({ board, replies: ["busy", "ok"] });
  apply(ctx, {
    boards: [board],
    roles: { dispatcher },
    ...base,
    deliveryRetries: 2,
    deliveryBackoffMs: 20,
    deliveryBackoffMaxMs: 20,
    deliveryRetryTickMs: 60_000,
  });
  assert.ok(await waitFor(() => ctx.calls.length >= 2), `недобор не повторялся: попыток ${ctx.calls.length}`);
  assert.ok(await waitFor(() => deliveredKeys(board).includes("board:refill:short")), "недобор не доставлен после busy");
  assert.deepEqual(pendingEntries(board), {}, "недобор остался в очереди");
  assert.equal(ctx.calls[0].sessionId, dispatcher);
  assert.ok(ctx.calls.every((call) => call.mode === "queue"));
  assert.ok(diagSteps("prompt-busy").some((item) => item.session === dispatcher), "busy недобора не виден в диагностике");
  ctx.pick("dispose")();
});

await check("устаревший наряд в очереди снимается, а не отправляется", async () => {
  const board = makeBoard([["065", "in-review", ""]]);
  const key = "065:in-review:2026-10-14T15:00:00Z";
  fs.writeFileSync(
    pendingFile(board),
    JSON.stringify({
      [key]: {
        cardId: "065",
        status: "in-review",
        kind: "in-review",
        sessionId: REVIEWER,
        text: "старый наряд",
        at: "2026-10-14T15:00:00Z",
        lastAttemptAt: new Date().toISOString(),
        attempts: 2,
        lastError: "agent busy",
        lastStatus: "busy",
        nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
      },
    }),
  );
  const ctx = makeCtx({ board, replies: "ok" });
  apply(ctx, { boards: [board], roles: { reviewer: REVIEWER }, catchUpMs: 60_000, debounceMs: 10, deliveryRetryTickMs: 20 });
  // Карточка уехала дальше: наряд в очереди устарел.
  writeCard(board, "065", "in-progress", "", "2026-10-14T16:00:00Z");
  assert.ok(await waitFor(() => diagSteps("queue-stale").length > 0), "устаревший наряд не снят");
  await sleep(80);
  assert.equal(ctx.calls.length, 0, "устаревший наряд не должен отправляться");
  assert.deepEqual(pendingEntries(board), {}, "устаревший наряд остался в очереди");
  assert.equal(readEvents(board, { type: "deliver.stale" }).length, 1, "снятый устаревший наряд — событие deliver.stale");
  ctx.pick("dispose")();
});

await check("тик очереди уважает nextAttemptAt: раньше времени наряд не отправляется", async () => {
  const board = makeBoard([["066", "in-review", ""]]);
  const key = "066:in-review:2026-10-14T15:00:00Z";
  const writePending = (nextAttemptAt) => {
    fs.writeFileSync(
      pendingFile(board),
      JSON.stringify({
        [key]: {
          cardId: "066",
          status: "in-review",
          kind: "in-review",
          sessionId: REVIEWER,
          text: "наряд #066 в очереди",
          at: "2026-10-14T15:00:00Z",
          lastAttemptAt: new Date().toISOString(),
          attempts: 2,
          lastError: "agent busy",
          lastStatus: "busy",
          nextAttemptAt,
        },
      }),
    );
  };
  writePending(new Date(Date.now() + 60_000).toISOString());
  const ctx = makeCtx({ board, replies: "ok" });
  apply(ctx, { boards: [board], roles: { reviewer: REVIEWER }, catchUpMs: 60_000, debounceMs: 10, deliveryRetryTickMs: 20 });
  await sleep(120);
  assert.equal(ctx.calls.length, 0, "наряд отправлен раньше nextAttemptAt");

  // Время повтора наступило — тик очереди доставляет наряд.
  writePending(new Date(Date.now() - 1000).toISOString());
  assert.ok(await waitFor(() => ctx.calls.length > 0), "наряд из очереди не отправлен после наступления времени");
  assert.ok(await waitFor(() => deliveredKeys(board).some((key2) => key2.startsWith("066:in-review:"))), "наряд не доставлен");
  assert.ok(await waitFor(() => Object.keys(pendingEntries(board)).length === 0), "наряд остался в очереди после доставки");
  ctx.pick("dispose")();
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
