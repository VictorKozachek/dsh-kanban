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

import {
  ROLES,
  ROLE_FILE,
  checkRoleMap,
  effectiveRoleMap,
  presetOfLog,
  readRoleMap,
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
  const lines = [JSON.stringify({ type: "session", version: 4, cwd: "/tmp", agentPreset: preset })];
  events.forEach((agentPreset, index) => {
    lines.push(JSON.stringify({ type: "agent-preset/selected", seq: index + 1, time: 1000 + index, data: { agentPreset } }));
  });
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(lines.join("\n") + "\n")));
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-roles-home-"));
  const board = makeBoard({ worker: A });
  const result = checkRoleMap({ boardRoot: board, home });
  assert.equal(result.ok, true, "неизвестная сессия — не повод считать карту неверной");
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.unverified, [{ role: "worker", sessionId: A }]);
});

await check("сверка: ручной id из конфига тоже проверяется и помечается manual", async () => {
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

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
