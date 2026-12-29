/**
 * Тесты `bin/doctor`: успешный проект и «пусто» (нет доски/профиля).
 *
 * Запуск: node dsh-kanban/test/doctor.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import zlib from "node:zlib";

import { writeSnapshot } from "../lib/board-md.js";
import { appendEvent } from "../lib/events.js";

const DOCTOR = path.resolve(import.meta.dirname, "..", "..", "bin", "doctor.mjs");
let passed = 0;
let failed = 0;

function report(name, error) {
  if (error) {
    failed += 1;
    console.log(`   ПРОВАЛ: ${name}\n      ${error.message}`);
    return;
  }
  passed += 1;
  console.log(`   ok: ${name}`);
}

async function check(name, fn) {
  try {
    await fn();
    report(name);
  } catch (error) {
    report(name, error);
  }
}

const UUID = "6af8ff46-f3e7-4640-8a2d-045543fbc030";

function makeWorld({ broken = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanban-doctor-"));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const tasks = path.join(project, ".kanban", "tasks");
  fs.mkdirSync(tasks, { recursive: true });
  fs.writeFileSync(
    path.join(tasks, "001.md"),
    ['---', 'id: "001"', 'title: Проба', 'status: todo', 'owner: ""', '---', ''].join("\n"),
  );
  fs.writeFileSync(path.join(tasks, "README.md"), "# Карточки\n");
  fs.mkdirSync(path.join(project, "bin"), { recursive: true });
  for (const name of ["task-new.sh", "task-move.sh", "task-commit.sh", "board-status.sh", "node.sh"]) {
    fs.writeFileSync(path.join(project, "bin", name), "#!/bin/bash\n");
  }
  fs.writeFileSync(path.join(project, "AGENTS.md"), "# правила\n");
  // Как после bin/kanban-init.sh: служебные файлы доски не должны пачкать дерево.
  fs.writeFileSync(
    path.join(project, ".gitignore"),
    "worktrees/\n**/.kanban/.sync/\n**/.kanban/.locks/\n**/.kanban/.events/\n**/.kanban/.metrics.json\n**/.kanban/.api-requests.json\n",
  );
  fs.writeFileSync(path.join(project, ".kanban", ".watcher-roles.json"), JSON.stringify({ worker: UUID }));
  const git = (...args) =>
    spawnSync("git", ["-C", project, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  git("init", "-q");
  git("config", "user.email", "doctor@test");
  git("config", "user.name", "doctor");
  git("add", "-A");
  git("commit", "-qm", "init");

  fs.mkdirSync(path.join(home, "profiles", "desktop"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "profiles", "desktop", "package.json"),
    JSON.stringify({ name: "desktop", dependencies: { "dsh-kanban": "link:x" }, dsh: { profile: { bundles: ["dsh-kanban"] } } }),
  );
  fs.writeFileSync(path.join(home, "cordis.patch.yml"), `- id: ui-kanban\n  config:\n    boards:\n      - ${project}\n`);
  fs.mkdirSync(path.join(home, "sessions", "--project--", UUID), { recursive: true });
  const diag = path.join(root, "diag.json");
  fs.writeFileSync(
    diag,
    JSON.stringify({
      pid: process.pid,
      heartbeatAt: new Date().toISOString(),
      applied: { boards: 1, watchers: 2 },
      watched: [project],
      fatal: null,
    }),
  );
  if (broken) {
    fs.rmSync(path.join(project, ".kanban", "tasks"), { recursive: true, force: true });
    fs.rmSync(path.join(home, "profiles"), { recursive: true, force: true });
  }
  return { root, project, home, diag };
}

function runDoctor(world, extraEnv = {}) {
  const result = spawnSync(process.execPath, [DOCTOR, "--project", world.project, "--json"], {
    env: { ...process.env, DSH_HOME: world.home, DSH_KANBAN_DIAG_PATH: world.diag, ...extraEnv },
    encoding: "utf8",
  });
  return { status: result.status, report: JSON.parse(result.stdout), stderr: result.stderr };
}

console.log("== doctor: успешная установка и пустой проект");

await check("успешный проект — 0 ошибок, код 0", async () => {
  const world = makeWorld();
  const { status, report } = runDoctor(world);
  assert.equal(report.summary.fail, 0, JSON.stringify(report.checks));
  assert.equal(report.summary.warn, 0, JSON.stringify(report.checks));
  assert.equal(status, 0);
  assert.ok(report.checks.some((item) => item.name === "роли" && item.level === "ok"));
});

await check("без доски и профиля — ошибки, код 2", async () => {
  const world = makeWorld({ broken: true });
  const { status, report } = runDoctor(world);
  assert.equal(report.summary.fail > 0, true);
  assert.equal(status, 2);
  const names = report.checks.filter((item) => item.level === "fail").map((item) => item.name);
  assert.ok(names.includes("доска проекта"), JSON.stringify(names));
  assert.ok(names.includes("плагин"), JSON.stringify(names));
});

console.log("== doctor: закрытый словарь статусов (#094, ТЗ §5.2)");

await check("карточка с неизвестным статусом — fail с подсказкой, код 2", async () => {
  const world = makeWorld();
  fs.writeFileSync(
    path.join(world.project, ".kanban", "tasks", "700.md"),
    ['---', 'id: "700"', 'title: Сломанный', 'status: wip', '---', ''].join("\n"),
  );
  const { status, report } = runDoctor(world);
  const check7 = report.checks.find((item) => item.name === "статусы");
  assert.ok(check7, "нет проверки статусов");
  assert.equal(check7.level, "fail", JSON.stringify(check7));
  assert.match(check7.detail, /unknown_status/);
  assert.match(check7.detail, /#700/);
  assert.match(check7.fix, /dropped/);
  assert.equal(status, 2);
});

await check("синоним review в карточке принимается без warning", async () => {
  const world = makeWorld();
  fs.writeFileSync(
    path.join(world.project, ".kanban", "tasks", "701.md"),
    ['---', 'id: "701"', 'title: Легаси', 'status: review', '---', ''].join("\n"),
  );
  const { status, report } = runDoctor(world);
  const check7 = report.checks.find((item) => item.name === "статусы");
  assert.ok(check7, "нет проверки статусов");
  assert.equal(check7.level, "ok", JSON.stringify(check7));
  assert.doesNotMatch(check7.detail, /legacy_status_alias/);
  assert.equal(status, 0);
});

await check("board.json с allow_legacy_status_aliases:false делает review ошибкой", async () => {
  const world = makeWorld();
  fs.writeFileSync(path.join(world.project, ".kanban", "board.json"), '{"allow_legacy_status_aliases": false}\n');
  fs.writeFileSync(
    path.join(world.project, ".kanban", "tasks", "702.md"),
    ['---', 'id: "702"', 'title: Легаси', 'status: review', '---', ''].join("\n"),
  );
  const { status, report } = runDoctor(world);
  const check7 = report.checks.find((item) => item.name === "статусы");
  assert.ok(check7, "нет проверки статусов");
  assert.equal(check7.level, "fail", JSON.stringify(check7));
  assert.equal(status, 2);
});

await check("все девять статусов — проверка зелёная", async () => {
  const world = makeWorld();
  const statuses = ["backlog", "todo", "in-progress", "in-review", "testing", "ready", "merged", "blocked", "dropped"];
  statuses.forEach((value, index) => {
    fs.writeFileSync(
      path.join(world.project, ".kanban", "tasks", `8${String(index).padStart(2, "0")}.md`),
      ['---', `id: "8${String(index).padStart(2, "0")}"`, "title: Статус", `status: ${value}`, '---', ''].join("\n"),
    );
  });
  const { status, report } = runDoctor(world);
  const check7 = report.checks.find((item) => item.name === "статусы");
  assert.equal(check7.level, "ok", JSON.stringify(check7));
  assert.equal(status, 0);
});

console.log("== doctor: BOARD.md и внешний kanban_sync (#100, ТЗ §5.3)");

const STUB = path.resolve(import.meta.dirname, "fixtures", "kanban_sync_stub.mjs");

function addSyncTool(world) {
  const tool = path.join(world.project, "tools", "kanban_sync.mjs");
  fs.mkdirSync(path.dirname(tool), { recursive: true });
  fs.copyFileSync(STUB, tool);
  // Генерируем отчёт тем же файлом: инструмент определяет свой корень по
  // собственному пути, как настоящий `kanban_sync.py`.
  const run = spawnSync(process.execPath, [tool, "--dir", world.project], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
}

await check("без внешнего kanban_sync проверка BOARD нейтральна", async () => {
  const world = makeWorld();
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "BOARD");
  assert.ok(item, "нет проверки BOARD");
  assert.equal(item.level, "ok", JSON.stringify(item));
  assert.match(item.detail, /не найден/);
  assert.equal(status, 0);
});

await check("BOARD, собранный внешним инструментом, проходит сверку", async () => {
  const world = makeWorld();
  addSyncTool(world);
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "BOARD");
  assert.equal(item.level, "ok", JSON.stringify(item));
  assert.match(item.detail, /расхождений нет/);
  assert.equal(status, 0);
});

await check("затёртый BOARD — fail с диффом снапшота", async () => {
  const world = makeWorld();
  addSyncTool(world);
  const boardText = fs.readFileSync(path.join(world.project, "BOARD.md"), "utf8");
  writeSnapshot(world.project, { text: boardText, tool: { path: "tools/kanban_sync.mjs" }, command: "stub" });
  fs.writeFileSync(path.join(world.project, "BOARD.md"), "# BOARD — .\n");
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "BOARD");
  assert.equal(item.level, "fail", JSON.stringify(item));
  assert.match(item.detail, /затёрт/);
  assert.match(item.fix, /board-refresh/);
  assert.equal(status, 2);
});

await check("BOARD отсутствует при найденном инструменте — warn", async () => {
  const world = makeWorld();
  fs.mkdirSync(path.join(world.project, "tools"), { recursive: true });
  fs.copyFileSync(STUB, path.join(world.project, "tools", "kanban_sync.mjs"));
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "BOARD");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.fix, /board-refresh/);
  assert.equal(status, 1);
});

await check("метка «.» корневой доски — норма, а «BOARD —» без метки — warn", async () => {
  const world = makeWorld();
  addSyncTool(world);
  const first = fs.readFileSync(path.join(world.project, "BOARD.md"), "utf8").split("\n")[0];
  assert.equal(first, "# BOARD — .", "заглушка повторяет вывод инструмента для корневой доски");
  const { report: okReport } = runDoctor(world);
  const okItem = okReport.checks.find((entry) => entry.name === "BOARD");
  assert.equal(okItem.level, "ok", JSON.stringify(okItem));

  // Инструмент, который сам печатает пустой заголовок: сверка с карточками
  // проходит, поэтому это warn, а не fail.
  const emptyWorld = makeWorld();
  const tool = path.join(emptyWorld.project, "tools", "kanban_sync.mjs");
  fs.mkdirSync(path.dirname(tool), { recursive: true });
  fs.copyFileSync(STUB, tool);
  const generated = spawnSync(process.execPath, [tool, "--dir", emptyWorld.project], {
    encoding: "utf8",
    env: { ...process.env, STUB_EMPTY_TITLE: "1" },
  });
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal(fs.readFileSync(path.join(emptyWorld.project, "BOARD.md"), "utf8").split("\n")[0], "# BOARD — ");

  // Тот же инструмент должен ответить и на --check: передаём ему режим через env.
  const { status, report } = runDoctor(emptyWorld, { STUB_EMPTY_TITLE: "1" });
  const item = report.checks.find((entry) => entry.name === "BOARD");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /заголовок BOARD пуст/);
  assert.equal(status, 1, "пустой заголовок — предупреждение, а не ошибка");
});

await check("неигнорируемый .kanban/.sync/ — warn: детект затирания выключен", async () => {
  const world = makeWorld();
  addSyncTool(world);
  fs.writeFileSync(path.join(world.project, ".gitignore"), "worktrees/\n");
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "BOARD");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /снапшот BOARD не пишется/);
  assert.match(item.fix, /\*\*\/\.kanban\/\.sync\//);
  assert.equal(status, 1);
});

await check("доска в подкаталоге: инструмент в корне репозитория виден doctor", async () => {
  const world = makeWorld();
  const sub = path.join(world.project, "backend");
  fs.mkdirSync(path.join(sub, ".kanban", "tasks"), { recursive: true });
  fs.writeFileSync(
    path.join(sub, ".kanban", "tasks", "001.md"),
    ['---', 'id: "001"', 'title: Подкаталожная', 'status: todo', 'owner: ""', '---', ""].join("\n"),
  );
  const subTool = path.join(world.project, "tools", "kanban_sync.mjs");
  fs.mkdirSync(path.dirname(subTool), { recursive: true });
  fs.copyFileSync(STUB, subTool);
  const git = (...gitArgs) =>
    spawnSync("git", ["-C", world.project, ...gitArgs], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  git("add", "-A");
  git("commit", "-qm", "sub-board");
  const sync = spawnSync(process.execPath, [subTool, "--dir", sub], { encoding: "utf8" });
  assert.equal(sync.status, 0, sync.stderr);

  const result = spawnSync(process.execPath, [DOCTOR, "--project", sub, "--json"], {
    env: { ...process.env, DSH_HOME: world.home, DSH_KANBAN_DIAG_PATH: world.diag },
    encoding: "utf8",
  });
  const report = JSON.parse(result.stdout);
  const item = report.checks.find((entry) => entry.name === "BOARD");
  assert.equal(item.level, "ok", JSON.stringify(item));
  assert.match(item.detail, /расхождений нет/, "инструмент из корня репозитория должен найтись");
});

console.log("== doctor: архив вместо удаления (#096, ТЗ §5.5)");

/** Закоммитить всё в мире doctor-теста. */
function commitWorld(world) {
  const git = (...args) =>
    spawnSync("git", ["-C", world.project, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  git("add", "-A");
  git("commit", "-qm", "test fixture");
}

function writeArchive(world, id, { reason = "дубль", status = "dropped" } = {}) {
  const dir = path.join(world.project, ".kanban", "archive");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${id}.md`),
    [
      "---",
      `id: "${id}"`,
      "title: Снятая карточка",
      `status: ${status}`,
      `archive_reason: ${reason}`,
      "archived: 2026-01-02T12:00:00Z",
      "---",
      "",
      "## Задача",
      "Снята в архив.",
      "",
    ].join("\n"),
  );
}

await check("физическое удаление карточки без архива — fail", async () => {
  const world = makeWorld();
  fs.rmSync(path.join(world.project, ".kanban", "tasks", "001.md"));
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "архив");
  assert.ok(item, "нет проверки архива");
  assert.equal(item.level, "fail", JSON.stringify(item));
  assert.match(item.detail, /#001/);
  assert.match(item.fix, /task-archive\.sh/);
  assert.equal(status, 2);
});

await check("архивная запись с причиной закрывает удаление", async () => {
  const world = makeWorld();
  writeArchive(world, "001", { reason: "дубль #002" });
  fs.rmSync(path.join(world.project, ".kanban", "tasks", "001.md"));
  commitWorld(world);
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "архив");
  assert.equal(item.level, "ok", JSON.stringify(item));
  assert.match(item.detail, /записей 1/);
  assert.equal(status, 0, JSON.stringify(report.checks.filter((entry) => entry.level !== "ok")));
});

await check("архив без причины — warn", async () => {
  const world = makeWorld();
  writeArchive(world, "001", { reason: "" });
  fs.rmSync(path.join(world.project, ".kanban", "tasks", "001.md"));
  commitWorld(world);
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "архив");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /нет причины/);
  assert.equal(status, 1);
});

await check("архив не в git — отдельное предупреждение", async () => {
  const world = makeWorld();
  // Карточка на месте, архивная запись появилась после коммита: untracked.
  writeArchive(world, "900", { reason: "снята" });
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "архив (git)");
  assert.ok(item, "нет проверки «архив (git)»");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /#900/);
  assert.equal(status, 1);
});

console.log("== doctor: игнор артефактов и дубли карточек (#097, ТЗ §5.6)");

await check("клон доски в .build не считается карточками и не даёт duplicate_card", async () => {
  const world = makeWorld();
  const tasks = path.join(world.project, ".kanban", "tasks");
  // Клон доски в артефактном каталоге — те же id, но это не карточки доски.
  const clone = path.join(world.project, ".build", "review", ".kanban", "tasks");
  fs.mkdirSync(clone, { recursive: true });
  fs.copyFileSync(path.join(tasks, "001.md"), path.join(clone, "001.md"));
  const reviewClone = path.join(world.project, ".review-42", ".kanban", "tasks");
  fs.mkdirSync(reviewClone, { recursive: true });
  fs.copyFileSync(path.join(tasks, "001.md"), path.join(reviewClone, "001.md"));
  const dup = runDoctor(world).report.checks.find((entry) => entry.name === "дубли");
  assert.equal(dup.level, "ok", JSON.stringify(dup));
  assert.match(dup.detail, /проверено 1/);
});

await check("два файла с одним id в .kanban/tasks — duplicate_card", async () => {
  const world = makeWorld();
  fs.writeFileSync(
    path.join(world.project, ".kanban", "tasks", "001-copy.md"),
    ['---', 'id: "001"', 'title: Копия', 'status: todo', '---', ""].join("\n"),
  );
  const { status, report } = runDoctor(world);
  const dup = report.checks.find((entry) => entry.name === "дубли");
  assert.equal(dup.level, "fail", JSON.stringify(dup));
  assert.match(dup.detail, /duplicate_card/);
  assert.match(dup.detail, /001-copy\.md/);
  assert.match(dup.detail, /001\.md/);
  assert.equal(status, 2);
});

console.log("== doctor: карта ролей и пресеты сессий (#098, ТЗ §5.4)");

/** Лог сессии v4 для проверки пресета (тот же формат, что читает session-log.js). */
function writeDoctorLog(home, uuid, preset) {
  const dir = path.join(home, "sessions", "--project--", `session-${uuid.replace(/^session-/, "")}`);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [JSON.stringify({ type: "session", version: 4, cwd: "/tmp", agentPreset: preset })];
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(lines.join("\n") + "\n")));
}

await check("карта ролей расходится с пресетом сессии — warn", async () => {
  const world = makeWorld();
  // В .watcher-roles.json роль worker закреплена за UUID; у его сессии пресет reviewer.
  writeDoctorLog(world.home, UUID, "reviewer");
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "роли");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /worker: у сессии пресет reviewer, а не worker/);
  assert.equal(status, 1);
});

await check("карта ролей совпадает с пресетом сессии — ok", async () => {
  const world = makeWorld();
  writeDoctorLog(world.home, UUID, "worker");
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "роли");
  assert.equal(item.level, "ok", JSON.stringify(item));
  assert.equal(status, 0);
});

console.log("== doctor: файловая очередь нарядов (#099)");

await check("очередь нарядов видна в doctor: вид, класс, попытки, причина", async () => {
  const world = makeWorld();
  fs.writeFileSync(
    path.join(world.project, ".kanban", ".watcher-pending.json"),
    JSON.stringify({
      "001:in-review:2026-10-14T15:00:00Z": {
        cardId: "001",
        status: "in-review",
        kind: "review",
        sessionId: UUID,
        text: "наряд",
        at: "2026-10-14T15:00:00Z",
        lastAttemptAt: "2026-10-14T15:01:00Z",
        attempts: 4,
        lastError: "session/agent-busy: занята",
        lastStatus: "busy",
        nextAttemptAt: "2026-10-14T15:02:00Z",
      },
    }),
  );
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "pending");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /1 наряд\(ов\) в файловой очереди/);
  assert.match(item.detail, /#001/);
  assert.match(item.detail, /busy/);
  assert.match(item.detail, /попыток 4/);
  assert.match(item.detail, /agent-busy/);
  assert.match(item.fix, /agent-busy/);
  assert.equal(status, 1);
});

await check("пустая очередь — ok", async () => {
  const world = makeWorld();
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "pending");
  assert.equal(item.level, "ok", JSON.stringify(item));
  assert.equal(status, 0);
});

console.log("== doctor: события, метрики, tracker и .gitignore (#101)");

await check("tracker: merged без tracker на доске с трекером — warn; без трекера — ok", async () => {
  const world = makeWorld();
  const { status, report } = runDoctor(world);
  const plain = report.checks.find((entry) => entry.name === "tracker");
  assert.equal(plain.level, "ok", JSON.stringify(plain));
  assert.match(plain.detail, /не используется/);
  assert.equal(status, 0);

  // Доска пользуется трекером: у 001 tracker есть, 002 слита без него.
  fs.writeFileSync(
    path.join(world.project, ".kanban", "tasks", "001.md"),
    ['---', 'id: "001"', 'title: Проба', 'status: todo', 'owner: ""', 'tracker: "ABC-1"', '---', ''].join("\n"),
  );
  fs.writeFileSync(
    path.join(world.project, ".kanban", "tasks", "002.md"),
    ['---', 'id: "002"', 'title: Слита без трекера', 'status: merged', 'owner: ""', '---', ''].join("\n"),
  );
  const { status: code, report: withTracker } = runDoctor(world);
  const item = withTracker.checks.find((entry) => entry.name === "tracker");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /#002 merged, но tracker не заполнен/);
  assert.match(item.fix, /validate_cards\.py/);
  assert.equal(code, 1);
});

await check("метрики: файл читается, проблемы WIP/очереди видны", async () => {
  const world = makeWorld();
  const metricsFile = path.join(world.project, ".kanban", ".metrics.json");
  fs.writeFileSync(
    metricsFile,
    JSON.stringify({
      version: 1,
      board: world.project,
      cards: { total: 2, byStatus: { "in-progress": 2 } },
      wip: { count: 4, limit: 3, overLimit: true, cards: [] },
      undelivered: { count: 1, byStatus: { busy: 1 }, entries: [] },
      tracker: { issues: [] },
    }),
  );
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "метрики");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /WIP 4 > 3/);
  assert.match(item.detail, /недоставленных нарядов: 1/);
  assert.equal(status, 1);

  fs.writeFileSync(
    metricsFile,
    JSON.stringify({
      version: 1,
      board: world.project,
      cards: { total: 1, byStatus: { todo: 1 } },
      wip: { count: 1, limit: 3, overLimit: false, cards: [] },
      undelivered: { count: 0, byStatus: {}, entries: [] },
      tracker: { issues: [] },
    }),
  );
  const clean = runDoctor(world);
  const okItem = clean.report.checks.find((entry) => entry.name === "метрики");
  assert.equal(okItem.level, "ok", JSON.stringify(okItem));
  assert.match(okItem.detail, /WIP 1\/3, очередь 0/);
  assert.equal(clean.status, 0);
});

await check("события: журнал .events виден в doctor", async () => {
  const world = makeWorld();
  const before = runDoctor(world).report.checks.find((entry) => entry.name === "события");
  assert.equal(before.level, "ok");
  assert.match(before.detail, /ещё нет/);
  appendEvent(world.project, { type: "card.status_changed", card: "001", from: "todo", to: "in-progress" });
  const { report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "события");
  assert.equal(item.level, "ok", JSON.stringify(item));
  assert.match(item.detail, /файлов 1/);
  assert.match(item.detail, /card\.status_changed/);
});

await check(".gitignore без .events/.metrics.json — предупреждение", async () => {
  const world = makeWorld();
  fs.writeFileSync(path.join(world.project, ".gitignore"), "worktrees/\n");
  const { status, report } = runDoctor(world);
  const item = report.checks.find((entry) => entry.name === "gitignore");
  assert.equal(item.level, "warn", JSON.stringify(item));
  assert.match(item.detail, /\.kanban\/\.events\//);
  assert.match(item.detail, /\.kanban\/\.metrics\.json/);
  assert.match(item.fix, /gitignore/);
  assert.equal(status, 1);
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
