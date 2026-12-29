/**
 * Политика доставки: `agent-busy` ≠ сбой, ретраи с backoff, файловая очередь
 * (карточка #099, ТЗ §5.4/§12).
 *
 * Юнит-проверки чистого модуля `delivery-retry.js`: класс ошибки, пауза повтора,
 * настройки из строки плагина, человекочитаемая причина. Интеграция (ретраи и
 * очередь в живом стороже) — в `delivery-queue.test.mjs`.
 *
 * Запуск: node dsh-kanban/test/delivery-retry.test.mjs
 */
import assert from "node:assert/strict";

import {
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_BACKOFF_MS,
  DEFAULT_RETRIES,
  DEFAULT_RETRY_TICK_MS,
  classifyPromptError,
  deliveryReason,
  deliverySettings,
  nextAttemptIso,
  retryDelayMs,
} from "../lib/delivery-retry.js";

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

await check("agent-busy — штатная занятость, не permanent и не failed", async () => {
  for (const error of [
    Object.assign(new Error("session busy with subagent"), { code: "session/agent-busy" }),
    new Error("agent busy, try later"),
    new Error("session busy"),
  ]) {
    const classified = classifyPromptError(error);
    assert.equal(classified.kind, "busy", `не распознан busy: ${error.message}`);
    assert.equal(classified.busy, true);
    assert.equal(classified.permanent, false, "busy не должен быть permanent");
  }
});

await check("недоступный получатель — permanent", async () => {
  for (const message of ["session/not-found: session-x", "is owned by subagent routing", "agent-preset/locked: reviewer"]) {
    const classified = classifyPromptError(new Error(message));
    assert.equal(classified.kind, "permanent", `не распознан permanent: ${message}`);
    assert.equal(classified.permanent, true);
    assert.equal(classified.busy, false);
  }
});

await check("прочая ошибка — failed (повторяем с backoff)", async () => {
  const classified = classifyPromptError(Object.assign(new Error("boom"), { code: "ECONNREFUSED" }));
  assert.equal(classified.kind, "failed");
  assert.equal(classified.permanent, false);
  assert.equal(classified.busy, false);
  const empty = classifyPromptError(undefined);
  assert.equal(empty.kind, "failed");
});

await check("backoff: экспонента от базы с потолком, без джиттера", async () => {
  assert.equal(retryDelayMs(1, { backoffMs: 1000, backoffMaxMs: 60000 }), 1000);
  assert.equal(retryDelayMs(2, { backoffMs: 1000, backoffMaxMs: 60000 }), 2000);
  assert.equal(retryDelayMs(3, { backoffMs: 1000, backoffMaxMs: 60000 }), 4000);
  assert.equal(retryDelayMs(10, { backoffMs: 1000, backoffMaxMs: 60000 }), 60000, "пауза ограничена потолком");
  assert.equal(retryDelayMs(1, { backoffMs: 0, backoffMaxMs: 100 }), 0);
  assert.equal(retryDelayMs(2, { backoffMs: 500, backoffMaxMs: 700 }), 700);
  // Мусор в настройках — умолчания, а не NaN.
  assert.equal(retryDelayMs(1, {}), DEFAULT_BACKOFF_MS);
  assert.equal(retryDelayMs(1, { backoffMs: "abc" }), DEFAULT_BACKOFF_MS);
});

await check("настройки доставки из строки плагина: умолчания и мусор", async () => {
  assert.deepEqual(deliverySettings({}), {
    retries: DEFAULT_RETRIES,
    backoffMs: DEFAULT_BACKOFF_MS,
    backoffMaxMs: DEFAULT_BACKOFF_MAX_MS,
    retryTickMs: DEFAULT_RETRY_TICK_MS,
  });
  assert.equal(DEFAULT_RETRIES, 3);
  assert.equal(DEFAULT_BACKOFF_MS, 1000);
  assert.equal(DEFAULT_BACKOFF_MAX_MS, 60_000);
  assert.equal(DEFAULT_RETRY_TICK_MS, 30_000);
  assert.deepEqual(deliverySettings({ deliveryRetries: 1, deliveryBackoffMs: 20, deliveryBackoffMaxMs: 50, deliveryRetryTickMs: 5 }), {
    retries: 1,
    backoffMs: 20,
    backoffMaxMs: 50,
    retryTickMs: 5,
  });
  // 0 повторов допустим (только первая попытка); отрицательное и мусор — умолчание.
  assert.equal(deliverySettings({ deliveryRetries: 0 }).retries, 0);
  assert.equal(deliverySettings({ deliveryRetries: -1 }).retries, DEFAULT_RETRIES);
  assert.equal(deliverySettings({ deliveryBackoffMs: "abc" }).backoffMs, DEFAULT_BACKOFF_MS);
  assert.equal(deliverySettings({ deliveryRetryTickMs: 0 }).retryTickMs, DEFAULT_RETRY_TICK_MS);
});

await check("время следующей попытки и человекочитаемая причина", async () => {
  assert.equal(nextAttemptIso(1500, 1000), new Date(2500).toISOString());
  assert.ok(deliveryReason("busy", "session/agent-busy").includes("agent-busy"));
  assert.ok(deliveryReason("permanent", "not found").includes("недоступен"));
  assert.ok(deliveryReason("timeout", "15 с").includes("таймаут"));
  assert.ok(deliveryReason("failed", "boom").includes("boom"));
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
