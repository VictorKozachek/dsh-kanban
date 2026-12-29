/**
 * Карта ролей доски и сверка с пресетами сессий (ТЗ §5.4, карточка #098).
 *
 * Проверяем поведение:
 *   - роль по пресету (`worker`, `preset-reviewer`, посторонний пресет);
 *   - карта ролей читается/пишется в прежнем формате (контракт с doctor и
 *     bin/session-preset.mjs), ручной id из конфига главнее автокарты;
 *   - пресет сессии берётся из её лога (заголовок + последнее событие
 *     `agent-preset/selected`): карта, разошедшаяся с пресетами, даёт
 *     `mismatches`; отсутствие лога — `unverified`, а не расхождение.
 *
 * Запуск: node dsh-kanban/test/watcher-roles.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";

import {
  ROLES,
  ROLE_FILE,
  checkRoleMap,
  checkRoleMapByMap,
  effectiveRoleMap,
  presetCacheStats,
  presetOfLog,
  readRoleMap,
  resetPresetCache,
  roleMismatchLines,
  roleOfPreset,
  writeRoleMap,
} from "../lib/watcher-roles.js";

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

/** Лог сессии DSH v4 (zstd-кадр): заголовок + события. */
function writeSessionLog(home, uuid, { preset = "worker", events = [], withLog = true } = {}) {
  const dir = path.join(home, "sessions", "project", `session-${uuid}`);
  fs.mkdirSync(dir, { recursive: true });
  if (!withLog) return;
  const header = { type: "session", version: 4, cwd: "/tmp" };
  if (preset !== null) header.agentPreset = preset;
  const lines = [JSON.stringify(header)];
  events.forEach((agentPreset, index) => {
    lines.push(JSON.stringify({ type: "agent-preset/selected", seq: index + 1, time: 1000 + index, data: { agentPreset } }));
  });
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(lines.join("\n") + "\n")));
}

/** Дописать в лог кадр с событием выбора пресета (как это делает живой DSH). */
function appendPresetEvent(home, uuid, agentPreset) {
  const file = path.join(home, "sessions", "project", `session-${uuid}`, "session.v4.jsonl.zstd");
  const frame = zlib.zstdCompressSync(
    Buffer.from(JSON.stringify({ type: "agent-preset/selected", seq: 99, time: 2000, data: { agentPreset } }) + "\n"),
  );
  fs.appendFileSync(file, frame);
  return frame.length;
}

/** Дописать большой кадр с шумом (имитация живого лога на мегабайты). */
function appendBulkFrame(home, uuid, bytes = 700_000) {
  const file = path.join(home, "sessions", "project", `session-${uuid}`, "session.v4.jsonl.zstd");
  const noise = crypto.randomBytes(bytes).toString("base64");
  const frame = zlib.zstdCompressSync(
    Buffer.from(JSON.stringify({ type: "assistant/message", seq: 50, time: 1500, data: { text: noise } }) + "\n"),
  );
  fs.appendFileSync(file, frame);
  return frame.length;
}

/** Лог из отдельных кадров: заголовок, шум, события выбора пресета. */
function writeFramesLog(home, uuid, frames) {
  const file = path.join(home, "sessions", "project", `session-${uuid}`, "session.v4.jsonl.zstd");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const parts = frames.map((lines) => zlib.zstdCompressSync(Buffer.from(lines.map((line) => JSON.stringify(line)).join("\n") + "\n")));
  fs.writeFileSync(file, Buffer.concat(parts));
  return file;
}
function headerLine(preset) {
  const header = { type: "session", version: 4, cwd: "/tmp" };
  if (preset !== null) header.agentPreset = preset;
  return header;
}
function presetLine(agentPreset) {
  return { type: "agent-preset/selected", seq: 1, time: 1, data: { agentPreset } };
}
function noiseLine(index, bytes = 1500) {
  return { type: "assistant/message", seq: index, time: index, data: { text: crypto.randomBytes(bytes).toString("base64") } };
}

function makeBoard(roles = {}) {
  const board = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-"));
  fs.mkdirSync(path.join(board, ".kanban", "tasks"), { recursive: true });
  if (Object.keys(roles).length > 0) fs.writeFileSync(path.join(board, ".kanban", ROLE_FILE), JSON.stringify(roles));
  return board;
}

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

await check("роль по пресету: свои роли и префикс preset-", async () => {
  assert.deepEqual([...ROLES], ["dispatcher", "worker", "reviewer", "verifier"]);
  assert.equal(roleOfPreset("worker"), "worker");
  assert.equal(roleOfPreset("preset-reviewer"), "reviewer");
  assert.equal(roleOfPreset("standard"), null);
  assert.equal(roleOfPreset(""), null);
});

await check("карта ролей: плоский формат-контракт, лишние ключи отбрасываются", async () => {
  const board = makeBoard();
  writeRoleMap(board, { worker: `session-${A}`, reviewer: B, unknown: "x", dispatcher: "" });
  const raw = JSON.parse(fs.readFileSync(path.join(board, ".kanban", ROLE_FILE), "utf8"));
  assert.deepEqual(raw, { worker: `session-${A}`, reviewer: B }, "только роли, без служебных полей");
  assert.deepEqual(readRoleMap(board), { worker: `session-${A}`, reviewer: B });
  assert.equal(fs.readdirSync(path.join(board, ".kanban")).filter((name) => name.includes(".tmp-")).length, 0);
  // Битый файл не ломает чтение.
  fs.writeFileSync(path.join(board, ".kanban", ROLE_FILE), "{ битый");
  assert.deepEqual(readRoleMap(board), {});
});

await check("эффективная карта: ручной id из конфига главнее автокарты", async () => {
  const board = makeBoard({ worker: A, reviewer: B });
  const effective = effectiveRoleMap({ boardRoot: board, configured: { worker: C } });
  assert.equal(effective.map.worker, C, "ручной id главнее");
  assert.equal(effective.map.reviewer, B, "остальные — из автокарты");
  assert.deepEqual(effective.manual, ["worker"]);
});

await check("пресет сессии: заголовок лога и последнее событие выбора", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: "worker" });
  writeSessionLog(home, B, { preset: "standard", events: ["reviewer"] });
  writeSessionLog(home, C, { preset: "worker", events: ["testing-ish", "verifier"] });
  const index = new Map([
    [A, path.join(home, "sessions", "project", `session-${A}`, "session.v4.jsonl.zstd")],
    [B, path.join(home, "sessions", "project", `session-${B}`, "session.v4.jsonl.zstd")],
    [C, path.join(home, "sessions", "project", `session-${C}`, "session.v4.jsonl.zstd")],
  ]);
  assert.equal(presetOfLog(index.get(A)), "worker");
  assert.equal(presetOfLog(index.get(B)), "reviewer", "последнее событие главнее заголовка");
  assert.equal(presetOfLog(index.get(C)), "verifier");
  assert.equal(presetOfLog(path.join(home, "нет-файла")), "");
});

await check("сверка: карта совпадает с пресетами", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: "worker" });
  writeSessionLog(home, B, { preset: "standard", events: ["reviewer"] });
  const board = makeBoard({ worker: A, reviewer: `session-${B}` });
  const result = checkRoleMap({ boardRoot: board, home });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.unverified, []);
});

await check("сверка: у сессии другой пресет — расхождение (warning)", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: "reviewer" });
  writeSessionLog(home, B, { preset: "standard" });
  const board = makeBoard({ worker: A, reviewer: B });
  const result = checkRoleMap({ boardRoot: board, home });
  assert.equal(result.ok, false);
  assert.deepEqual(result.mismatches, [
    { role: "worker", sessionId: A, preset: "reviewer", actual: "reviewer", manual: false },
    { role: "reviewer", sessionId: B, preset: "standard", actual: "", manual: false },
  ]);
  const lines = roleMismatchLines(result);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /роль worker/);
  assert.match(lines[0], /имеет пресет «reviewer»/);
  assert.match(lines[1], /«standard»/);
});

await check("сверка: без лога сессии — «не проверено», а не расхождение", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  const board = makeBoard({ worker: A });
  const result = checkRoleMap({ boardRoot: board, home });
  assert.equal(result.ok, true, "неизвестная сессия — не повод считать карту неверной");
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.unverified, [{ role: "worker", sessionId: A }]);
});

await check("сверка: ручной id из конфига тоже проверяется и помечается manual", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, C, { preset: "verifier" });
  const board = makeBoard({ worker: A });
  const result = checkRoleMap({ boardRoot: board, configured: { worker: C }, home });
  assert.equal(result.ok, false);
  assert.equal(result.mismatches.length, 1);
  assert.equal(result.mismatches[0].role, "worker");
  assert.equal(result.mismatches[0].sessionId, C);
  assert.equal(result.mismatches[0].manual, true);
  assert.match(roleMismatchLines(result)[0], /ручной id в строке плагина/);
});

await check("сверка: лог без пресета вовсе (старая сессия) — «не проверено», а не mismatch", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: null });
  const board = makeBoard({ worker: A });
  const result = checkRoleMap({ boardRoot: board, home });
  assert.equal(result.ok, true, "без пресета в логе карту считать неверной нельзя");
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.unverified, [{ role: "worker", sessionId: A }]);
});

await check("кеш пресетов: две доски с одной картой не декодируют лог дважды", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: "worker" });
  writeSessionLog(home, B, { preset: "reviewer" });
  const board1 = makeBoard({ worker: A, reviewer: B });
  const board2 = makeBoard({ worker: A, reviewer: B });

  const first = checkRoleMap({ boardRoot: board1, home });
  assert.equal(first.ok, true);
  assert.equal(presetCacheStats().reads, 2, "первый проход читает два лога (две сессии)");

  // Вторая доска с той же картой: пресеты уже в кеше — файлы не перечитываются.
  const second = checkRoleMap({ boardRoot: board2, home });
  assert.equal(second.ok, true);
  assert.equal(presetCacheStats().reads, 2, "вторая доска не должна декодировать логи заново");

  // Повторный вызов в пределах кеша тоже не читает лог.
  checkRoleMap({ boardRoot: board1, home });
  checkRoleMapByMap({ map: { worker: A, reviewer: B }, manual: [], home });
  assert.equal(presetCacheStats().reads, 2);
});

await check("кеш пресетов: изменившийся лог (mtime/размер) читается заново", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: "worker" });
  const board = makeBoard({ worker: A });
  assert.equal(checkRoleMap({ boardRoot: board, home }).ok, true);
  assert.equal(presetCacheStats().reads, 1);

  // Сессия сменила пресет: в лог дописано событие (файл вырос).
  writeSessionLog(home, A, { preset: "worker", events: ["reviewer"] });
  const after = checkRoleMap({ boardRoot: board, home });
  assert.equal(presetCacheStats().reads, 2, "изменённый лог должен быть прочитан заново");
  assert.equal(after.ok, false);
  assert.equal(after.mismatches[0].preset, "reviewer");
});

await check("большой лог: точный пресет один раз полным проходом, дальше кеш", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: "standard", events: ["worker"] });
  // Надуваем лог мегабайтами: событие выбора пресета осталось в первых кадрах,
  // но точный ответ без полного прохода не получается (событие не в хвосте).
  for (let index = 0; index < 3; index += 1) appendBulkFrame(home, A, 700_000);
  const file = path.join(home, "sessions", "project", `session-${A}`, "session.v4.jsonl.zstd");
  const size = fs.statSync(file).size;
  assert.equal(size > 1024 * 1024, true, "фикстура должна быть большой");

  const board = makeBoard({ worker: A });
  const result = checkRoleMap({ boardRoot: board, home });
  assert.equal(result.ok, true, "пресет из первого кадра должен найтись");
  const stats = presetCacheStats();
  assert.equal(stats.deep, 1, "неточная оценка требует полного прохода");
  assert.equal(stats.bytesRead > size, true, "полный проход читает лог целиком");

  // Кеш: повторная сверка лог не читает.
  assert.equal(checkRoleMap({ boardRoot: board, home }).ok, true);
  assert.equal(presetCacheStats().reads, stats.reads, "повторная сверка не читает лог");
});

await check("кеш пресетов: изменившийся живой лог дочитывается по хвосту, а не целиком", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: "standard", events: ["worker"] });
  for (let index = 0; index < 3; index += 1) appendBulkFrame(home, A, 700_000);
  const file = path.join(home, "sessions", "project", `session-${A}`, "session.v4.jsonl.zstd");
  const board = makeBoard({ worker: A });
  assert.equal(checkRoleMap({ boardRoot: board, home }).ok, true);
  const first = presetCacheStats();
  const sizeBefore = fs.statSync(file).size;

  // Сессия сменила пресет: живой лог вырос на пару кадров (событие в конце).
  appendPresetEvent(home, A, "reviewer");
  const sizeAfter = fs.statSync(file).size;
  const after = checkRoleMap({ boardRoot: board, home });
  assert.equal(after.ok, false);
  assert.equal(after.mismatches[0].preset, "reviewer");
  const second = presetCacheStats();
  assert.equal(second.reads, first.reads + 1, "дописанный хвост должен быть прочитан один раз");
  const delta = second.bytesRead - first.bytesRead;
  assert.equal(delta <= 128 * 1024 + 256 * 1024, true, `прочитано ${delta} байт — изменившийся лог дочитывается по хвосту`);
  assert.equal(delta < sizeAfter, true);
  assert.equal(sizeAfter > sizeBefore, true);
});

await check("событие в хвосте большого лога важнее события в первых кадрах", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  writeSessionLog(home, A, { preset: "standard", events: ["worker"] });
  for (let index = 0; index < 3; index += 1) appendBulkFrame(home, A, 700_000);
  // session-preset дописал событие в самый конец.
  appendPresetEvent(home, A, "reviewer");
  const board = makeBoard({ reviewer: A });
  const result = checkRoleMap({ boardRoot: board, home });
  assert.equal(result.ok, true, "последнее событие (хвост) должно победить");
});

await check("событие в середине лога (ни голова, ни хвост): пресет из события, а не header", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  const frames = [[headerLine("standard")]];
  for (let index = 0; index < 100; index += 1) frames.push([noiseLine(index)]);
  frames.push([presetLine("worker")]);
  for (let index = 0; index < 200; index += 1) frames.push([noiseLine(index)]);
  const file = writeFramesLog(home, A, frames);
  const size = fs.statSync(file).size;
  assert.equal(size > 128 * 1024 + 256 * 1024, true, `фикстура ${size} байт: событие должно быть и вне пробы головы, и вне хвоста`);

  // Точный ответ по умолчанию — из события в середине, а не header «standard».
  assert.equal(presetOfLog(file), "worker", "событие в середине лога должно победить заголовок");
  const stats = presetCacheStats();
  assert.ok(stats.deep >= 1, "для неточной оценки нужен полный проход по кадрам");
  // Кеш: повторный вызов не читает лог заново.
  const before = presetCacheStats().reads;
  assert.equal(presetOfLog(file), "worker");
  assert.equal(presetCacheStats().reads, before, "повторный вызов в пределах кеша не читает лог");

  // Сверка: роль worker совпадает, роль reviewer — расхождение именно с worker.
  const board = makeBoard({ worker: A });
  const ok = checkRoleMap({ boardRoot: board, home });
  assert.equal(ok.ok, true, "ложное расхождение из-за header: " + JSON.stringify(ok.mismatches));
  const other = makeBoard({ reviewer: A });
  const mismatch = checkRoleMap({ boardRoot: other, home });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.mismatches[0].preset, "worker", "в расхождении — пресет из события, не header");
});

await check("смена пресета в середине лога ловится, даже если оценка из головы совпадает с ролью", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  // Заголовок standard → событие worker (в голове) → шум → событие reviewer
  // (в середине, вне головы 128 КБ и хвоста 256 КБ) → шум.
  const frames = [[headerLine("standard")], [presetLine("worker")]];
  for (let index = 0; index < 200; index += 1) frames.push([noiseLine(index)]);
  frames.push([presetLine("reviewer")]);
  for (let index = 0; index < 400; index += 1) frames.push([noiseLine(index)]);
  // В одном кадре с заголовком не обязательно: как в реальных логах, worker —
  // отдельный кадр в голове.
  const file = writeFramesLog(home, A, frames);
  const size = fs.statSync(file).size;
  assert.equal(size > 128 * 1024 + 256 * 1024, true, `фикстура ${size} байт`);

  // Точный ответ видит последнее событие (reviewer), а не оценку из головы (worker).
  assert.equal(presetOfLog(file), "reviewer");

  // Оценка из головы совпала бы с ролью worker — раньше это давало false negative.
  // Теперь сверка идёт по точному пресету: сессия в роли worker — расхождение.
  const board = makeBoard({ worker: A });
  const result = checkRoleMap({ boardRoot: board, home });
  assert.equal(result.ok, false, "смена пресета в середине лога должна ловиться");
  assert.equal(result.mismatches[0].preset, "reviewer");
  assert.equal(result.mismatches[0].actual, "reviewer");
  assert.equal(result.mismatches[0].role, "worker");

  // А в роли reviewer — совпадает.
  assert.equal(checkRoleMap({ boardRoot: makeBoard({ reviewer: A }), home }).ok, true);
});

await check("после полного прохода дописанный хвост дочитывается, а лог не перечитывается", async () => {
  resetPresetCache();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  const frames = [[headerLine("standard")]];
  for (let index = 0; index < 100; index += 1) frames.push([noiseLine(index)]);
  frames.push([presetLine("worker")]);
  for (let index = 0; index < 200; index += 1) frames.push([noiseLine(index)]);
  const file = writeFramesLog(home, A, frames);
  assert.equal(presetOfLog(file), "worker");
  const before = presetCacheStats();

  // Живой лог дописали: событие смены пресета в новом кадре.
  const frame = zlib.zstdCompressSync(Buffer.from(JSON.stringify(presetLine("reviewer")) + "\n"));
  fs.appendFileSync(file, frame);
  assert.equal(presetOfLog(file), "reviewer", "новое событие в хвосте должно обновить пресет");
  const after = presetCacheStats();
  assert.equal(after.bytesRead - before.bytesRead, frame.length, "при дописывании читается только новый кадр");
  assert.equal(after.deep, before.deep, "новое событие в хвосте не требует полного прохода");
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
