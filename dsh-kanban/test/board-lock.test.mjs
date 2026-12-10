import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve("bin/board-lock.mjs");
const node = process.execPath;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-board-lock-"));
fs.mkdirSync(path.join(root, ".kanban"), { recursive: true });
const run = (args) => execFileSync(node, [script, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const token = run(["acquire", "--root", root, "--session", "session-a", "--ttl", "2"]);
assert.ok(token.length > 10);
const lock = JSON.parse(fs.readFileSync(path.join(root, ".kanban", ".lock"), "utf8"));
assert.equal(lock.sessionId, "session-a");
assert.equal(lock.ttl_sec, 2);
assert.ok(Number.isInteger(lock.pid) && lock.pid > 0);

let contended = false;
try { run(["acquire", "--root", root, "--session", "session-b"]); } catch (error) { contended = error.status === 3; }
assert.equal(contended, true, "чужой writer не получил board_locked");

run(["release", "--root", root, "--token", token]);
const after = JSON.parse(run(["status", "--root", root]));
assert.equal(after.locked, false);

const token2 = run(["acquire", "--root", root, "--session", "session-c", "--ttl", "1"]);
await new Promise((r) => setTimeout(r, 1200));
const token3 = run(["acquire", "--root", root, "--session", "session-d"]);
assert.notEqual(token3, token2, "истёкший lock не перехвачен");
run(["release", "--root", root, "--token", token3]);
console.log("board-lock.test.mjs: все проверки прошли");
