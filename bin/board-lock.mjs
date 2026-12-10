#!/usr/bin/env node
/**
 * Board-wide single-writer lock для `.kanban` (ТЗ §5.1).
 *
 *   node bin/board-lock.mjs acquire --root <board> [--session ID] [--ttl 120]
 *   node bin/board-lock.mjs release --root <board> --token <token>
 *   node bin/board-lock.mjs status  --root <board>
 *
 * Lock-файл `.kanban/.lock`: {pid, sessionId, host, ts, ttl_sec, token}.
 * Живой чужой lock → exit 3 `board_locked`; истёкший TTL или мёртвый pid
 * перехватывается. Внешние writer'ы (kanban_sync, task-move) обязаны вызывать
 * этот CLI.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
const command = args[0];
const flag = (name, fallback = undefined) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const root = path.resolve(flag("--root", process.cwd()));
const file = path.join(root, ".kanban", ".lock");
const ttl = Math.max(1, Number(flag("--ttl", process.env.KANBAN_BOARD_LOCK_TTL ?? 120)) || 120);
const sessionId = String(flag("--session", process.env.DSH_SESSION_ID ?? `pid-${process.ppid}`));
const host = os.hostname();

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function holderText(lock) {
  return `${lock.sessionId ?? lock.pid} на ${lock.host ?? "?"}`;
}

function isFresh(lock) {
  if (!lock) return false;
  const age = Date.now() - Number(lock.ts ?? 0);
  if (!Number.isFinite(age) || age > Number(lock.ttl_sec ?? 0) * 1000) return false;
  if (lock.host === host && !pidAlive(Number(lock.pid))) return false;
  return true;
}

function acquire() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = randomUUID();
    // pid родителя: CLI — короткоживущий, но writer (task-move/shell) ещё жив.
    const value = { pid: process.ppid || process.pid, sessionId, host, ts: Date.now(), ttl_sec: ttl, token };
    let fd;
    try {
      fd = fs.openSync(file, "wx");
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const current = readLock();
      if (isFresh(current)) {
        console.error(`board_locked: доска занята writer'ом ${holderText(current)}`);
        process.exit(3);
      }
      try { fs.unlinkSync(file); } catch {}
      continue;
    }
    try {
      fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    } finally {
      fs.closeSync(fd);
    }
    process.stdout.write(token);
    return;
  }
  console.error("board_locked: не удалось взять lock после перехвата");
  process.exit(3);
}

function release() {
  const token = flag("--token");
  if (!token) {
    console.error("release требует --token");
    process.exit(2);
  }
  const current = readLock();
  if (!current) return;
  if (current.token !== token) {
    console.error(`board_locked: lock держит ${holderText(current)}, а не этот writer`);
    process.exit(3);
  }
  fs.unlinkSync(file);
}

function status() {
  const current = readLock();
  if (!current) {
    console.log(JSON.stringify({ locked: false }));
    return;
  }
  console.log(JSON.stringify({ locked: isFresh(current), ...current }));
}

if (command === "acquire") acquire();
else if (command === "release") release();
else if (command === "status") status();
else {
  console.error("usage: board-lock.mjs acquire|release|status --root <board>");
  process.exit(2);
}
