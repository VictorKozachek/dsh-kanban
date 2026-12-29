/**
 * Файл состояния сторожа (`.kanban/.watcher-state.json`, ТЗ §5.4, #098).
 *
 * Проверяем поведение:
 *   - старый плоский формат читается и мигрирует в версионированный;
 *   - ключи старше TTL выбрасываются (и не возвращаются);
 *   - запись атомарна (временный файл + rename, мусора не остаётся);
 *   - merge не затирает чужие ключи и не воскрешает снятые: два «обхода» с
 *     устаревшими снимками состояния не теряют доставленные наряды.
 *
 * Запуск: node dsh-kanban/test/watcher-state.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_TTL_DAYS,
  STATE_VERSION,
  atomicWriteJson,
  mergeWatcherState,
  readWatcherState,
  stateTtlMs,
  updateJsonObject,
} from "../lib/watcher-state.js";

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

function tempFile(name = ".watcher-state.json") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-state-"));
  return path.join(dir, name);
}

const NOW = Date.parse("2026-12-29T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

await check("версия формата и TTL по умолчанию — 14 дней", async () => {
  assert.equal(STATE_VERSION, 2);
  assert.equal(DEFAULT_TTL_DAYS, 14);
  assert.equal(stateTtlMs({}), 14 * DAY);
  assert.equal(stateTtlMs({ stateTtlDays: 3 }), 3 * DAY);
  assert.equal(stateTtlMs({ stateTtlDays: "abc" }), 14 * DAY, "битая настройка — умолчание");
});

await check("новый формат: version + keys, ключи читаются", async () => {
  const file = tempFile();
  const at = new Date(NOW - DAY).toISOString();
  fs.writeFileSync(file, JSON.stringify({ version: STATE_VERSION, updatedAt: at, keys: { "001:in-review:2026-12-28T00:00:00Z": at } }));
  const state = readWatcherState(file, { now: NOW, ttlMs: 14 * DAY });
  assert.deepEqual(state.keys, { "001:in-review:2026-12-28T00:00:00Z": at });
  assert.equal(state.migrated, false);
});

await check("старый плоский формат читается и помечается к миграции", async () => {
  const file = tempFile();
  fs.writeFileSync(
    file,
    JSON.stringify({ "001:in-review:2026-12-28T00:00:00Z": "2026-12-28T00:00:00Z", "002:todo:2026-12-27T00:00:00Z": "2026-12-27T00:00:00Z" }),
  );
  const state = readWatcherState(file, { now: NOW, ttlMs: 14 * DAY });
  assert.equal(state.migrated, true);
  assert.deepEqual(Object.keys(state.keys).sort(), ["001:in-review:2026-12-28T00:00:00Z", "002:todo:2026-12-27T00:00:00Z"]);
  const merged = mergeWatcherState(file, {}, { now: NOW, ttlMs: 14 * DAY });
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(raw.version, STATE_VERSION, "после записи формат новый");
  assert.equal(raw.keys["001:in-review:2026-12-28T00:00:00Z"], "2026-12-28T00:00:00Z");
  assert.ok(merged.keys);
});

await check("TTL: старые ключи выбрасываются, свежие остаются, мусор — тоже", async () => {
  const file = tempFile();
  const fresh = new Date(NOW - 2 * DAY).toISOString();
  const old = new Date(NOW - 30 * DAY).toISOString();
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: STATE_VERSION,
      keys: {
        fresh: fresh,
        old: old,
        garbage: "не дата",
      },
    }),
  );
  const state = readWatcherState(file, { now: NOW, ttlMs: 14 * DAY });
  assert.deepEqual(state.keys, { fresh });
  assert.equal(state.pruned, 2);
});

await check("атомарная запись: нет временных файлов, содержимое — валидный json", async () => {
  const file = tempFile();
  atomicWriteJson(file, { a: 1 });
  atomicWriteJson(file, { a: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2 });
  const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(leftovers, [], "временные файлы должны быть переименованы/убраны");
});

await check("ошибка записи не портит существующий файл", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-state-ro-"));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, JSON.stringify({ ok: true }));
  // Цель — каталог: rename в него не удастся, временный файл не должен остаться.
  const targetDir = path.join(dir, "as-dir");
  fs.mkdirSync(targetDir);
  assert.throws(() => atomicWriteJson(targetDir, { broken: true }), /ENOTEMPTY|EISDIR|EPERM|EEXIST/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ok: true }, "старый файл цел");
});

await check("merge не затирает ключи, добавленные другим обходом", async () => {
  const file = tempFile();
  mergeWatcherState(file, { add: { k1: new Date(NOW - 2 * DAY).toISOString() } }, { now: NOW, ttlMs: 14 * DAY });
  // Два «обхода» прочитали состояние до записи друг друга.
  const a = readWatcherState(file, { now: NOW, ttlMs: 14 * DAY });
  const b = readWatcherState(file, { now: NOW, ttlMs: 14 * DAY });
  a.keys.k2 = new Date(NOW).toISOString();
  b.keys.k3 = new Date(NOW).toISOString();
  mergeWatcherState(file, { add: { k2: a.keys.k2 } }, { now: NOW, ttlMs: 14 * DAY });
  mergeWatcherState(file, { add: { k3: b.keys.k3 } }, { now: NOW, ttlMs: 14 * DAY });
  const keys = Object.keys(readWatcherState(file, { now: NOW, ttlMs: 14 * DAY }).keys).sort();
  assert.deepEqual(keys, ["k1", "k2", "k3"], "устаревший снимок не должен терять k2");
});

await check("снятый ключ не воскресает от следующей записи", async () => {
  const file = tempFile();
  mergeWatcherState(
    file,
    { add: { k1: new Date(NOW).toISOString(), k2: new Date(NOW).toISOString() } },
    { now: NOW, ttlMs: 14 * DAY },
  );
  mergeWatcherState(file, { remove: ["k1"] }, { now: NOW, ttlMs: 14 * DAY });
  assert.deepEqual(Object.keys(readWatcherState(file, { now: NOW, ttlMs: 14 * DAY }).keys), ["k2"], "k1 снят");
  // Следующая запись (другой обход со старым снимком в памяти) добавляет k3.
  mergeWatcherState(file, { add: { k3: new Date(NOW).toISOString() } }, { now: NOW, ttlMs: 14 * DAY });
  const keys = Object.keys(readWatcherState(file, { now: NOW, ttlMs: 14 * DAY }).keys).sort();
  assert.deepEqual(keys, ["k2", "k3"], "k1 не вернулся из старого снимка");
});

await check("merge чистит просроченные ключи и пишет версию/время", async () => {
  const file = tempFile();
  const fresh = new Date(NOW - DAY).toISOString();
  const old = new Date(NOW - 20 * DAY).toISOString();
  fs.writeFileSync(file, JSON.stringify({ version: STATE_VERSION, keys: { fresh, old } }));
  mergeWatcherState(file, { add: { added: new Date(NOW).toISOString() } }, { now: NOW, ttlMs: 14 * DAY });
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(raw.version, STATE_VERSION);
  assert.equal(raw.updatedAt, new Date(NOW).toISOString());
  assert.deepEqual(Object.keys(raw.keys).sort(), ["added", "fresh"]);
});

await check("remove и add в одном вызове: удаление раньше добавления", async () => {
  const file = tempFile();
  mergeWatcherState(file, { add: { k1: new Date(NOW).toISOString() } }, { now: NOW, ttlMs: 14 * DAY });
  const keys = mergeWatcherState(file, { remove: ["k1"], add: { k2: new Date(NOW).toISOString() } }, { now: NOW, ttlMs: 14 * DAY }).keys;
  assert.deepEqual(Object.keys(keys).sort(), ["k2"]);
});

await check("updateJsonObject: две параллельные доставки не теряют записи друг друга", async () => {
  const file = tempFile(".watcher-pending.json");
  // Обе «доставки» прочитали один и тот же файл, но каждая применяет своё
  // изменение к свежему содержимому.
  updateJsonObject(file, (current) => {
    current.k1 = { cardId: "001" };
    return current;
  });
  updateJsonObject(file, (current) => {
    current.k2 = { cardId: "002" };
    return current;
  });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).sort(), ["k1", "k2"]);
});

await check("updateJsonObject: удаление, пустое обновление и битый файл", async () => {
  const file = tempFile(".watcher-pending.json");
  updateJsonObject(file, (current) => {
    current.k1 = 1;
    current.k2 = 2;
    return current;
  });
  updateJsonObject(file, (current) => {
    delete current.k1;
    return current;
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { k2: 2 });

  // Ничего не изменилось — файл не переписывается.
  const before = fs.readFileSync(file, "utf8");
  const unchanged = updateJsonObject(file, (current) => current);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(unchanged, { k2: 2 });

  // Битый/отсутствующий файл — начинаем с пустого объекта.
  fs.writeFileSync(file, "{ битый");
  const fresh = updateJsonObject(file, (current) => {
    current.k3 = 3;
    return current;
  });
  assert.deepEqual(fresh, { k3: 3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { k3: 3 });
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
