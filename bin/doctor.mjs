#!/usr/bin/env node
/**
 * `bin/doctor` — проверка установки и первых шагов.
 *
 * Отвечает на вопрос «почему наряды не идут / новичок всё сделал?» одним
 * прогоном: node/git, доска и протокол в проекте, установка плагина в профиль,
 * профильный конфиг (`boards`/`roots`), живая диагностика сторожа
 * (`/tmp/dsh-kanban-watch.diag.json`), карта ролей, pending.
 *
 * Коды выхода: 0 — всё хорошо, 1 — есть предупреждения, 2 — есть ошибки.
 *
 * Запуск:
 *   bin/doctor.sh                    # текущий проект
 *   bin/doctor.sh --project DIR      # другой проект
 *   bin/doctor.sh --json             # машинный отчёт
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { parseCard, parseStatus, statusOptionsFromBoard } from "../dsh-kanban/lib/watcher-core.js";
import {
  boardDiff,
  boardMetadata,
  findBoardSyncTool,
  readBoard,
  runBoardSync,
  snapshotWritable,
} from "../dsh-kanban/lib/board-md.js";
import { validateArchive } from "../dsh-kanban/lib/archive.js";
import { findDuplicateCards, isArtifactName } from "../dsh-kanban/lib/board-ignore.js";
import { checkRoleMap } from "../dsh-kanban/lib/watcher-roles.js";
import { readBoardCards } from "../dsh-kanban/lib/board-cards.js";
import { trackerIssues } from "../dsh-kanban/lib/tracker.js";
import { metricsIssues, readMetrics } from "../dsh-kanban/lib/metrics.js";
import { lastEvent, listEventFiles } from "../dsh-kanban/lib/events.js";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
let project = process.cwd();
const projectIndex = args.indexOf("--project");
if (projectIndex >= 0) {
  const value = args[projectIndex + 1];
  if (!value) {
    console.error("doctor: --project требует каталог");
    process.exit(2);
  }
  project = path.resolve(value);
}

const DSH_HOME = process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh");
const DIAG_PATH = process.env.DSH_KANBAN_DIAG_PATH ?? "/tmp/dsh-kanban-watch.diag.json";
const checks = [];

function add(level, name, detail, fix = "") {
  checks.push({ level, name, detail, fix });
}

function exists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch {
    return false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function run(cmd, cmdArgs, cwd) {
  try {
    return execFileSync(cmd, cmdArgs, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function real(value) {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

/* --- 1. Node --------------------------------------------------------------- */
add("ok", "node", process.version);

/* --- 2. Проект и доска ----------------------------------------------------- */
const tasksDir = path.join(project, ".kanban", "tasks");
if (!exists(tasksDir)) {
  add(
    "fail",
    "доска проекта",
    `нет каталога ${path.relative(project, tasksDir)}`,
    "разверните протокол: bin/kanban-init.sh <проект> (или создайте .kanban/tasks вручную)",
  );
} else {
  let cards = 0;
  try {
    cards = fs.readdirSync(tasksDir).filter((name) => name.endsWith(".md") && name !== "README.md").length;
  } catch {
    /* нет доступа — ниже диагностика покажет */
  }
  add("ok", "доска проекта", `.kanban/tasks — карточек: ${cards}`);
}

/* --- 2b. Статусы карточек: закрытый словарь (ТЗ §5.2) ---------------------- */
// Карточка с неизвестным статусом раньше молча рендерилась как backlog/todo.
// Теперь это ошибка `unknown_status`; легаси-синоним `review` — предупреждение,
// пока в board.json не выключен `allow_legacy_status_aliases` (default true до 1.0).
let statusOptions = statusOptionsFromBoard(null);
try {
  statusOptions = statusOptionsFromBoard(JSON.parse(fs.readFileSync(path.join(project, ".kanban", "board.json"), "utf8")));
} catch {
  /* нет board.json или битый — дефолт */
}
const unknownStatuses = [];
const legacyStatuses = [];
const checkStatus = (where, text) => {
  const card = parseCard(text);
  if (card.broken) return;
  try {
    const parsed = parseStatus(card.status, statusOptions);
    if (parsed.warning) legacyStatuses.push(`${where}#${card.id} «${parsed.warning.raw}» → ${parsed.status}`);
  } catch (error) {
    if (error.code !== "unknown_status") throw error;
    unknownStatuses.push(`${where}#${card.id} «${error.raw}»`);
  }
};
if (exists(tasksDir)) {
  try {
    for (const name of fs.readdirSync(tasksDir)) {
      if (!name.endsWith(".md") || name === "README.md") continue;
      checkStatus("", fs.readFileSync(path.join(tasksDir, name), "utf8"));
    }
  } catch {
    /* нет доступа — выше уже сказано про каталог */
  }
}
const doctorWorktrees = path.join(project, "worktrees");
try {
  for (const name of fs.readdirSync(doctorWorktrees)) {
    if (isArtifactName(name)) continue;
    const file = path.join(doctorWorktrees, name, ".kanban", "tasks", `${name}.md`);
    if (!exists(file)) continue;
    checkStatus(`worktrees/${name}/`, fs.readFileSync(file, "utf8"));
  }
} catch {
  /* рабочих деревьев нет — обычное дело */
}
if (unknownStatuses.length > 0) {
  add(
    "fail",
    "статусы",
    `unknown_status: ${unknownStatuses.join("; ")}`,
    "впишите статус из закрытого словаря: backlog, todo, in-progress, in-review, testing, ready, merged, blocked, dropped",
  );
} else if (legacyStatuses.length > 0) {
  add(
    "warn",
    "статусы",
    `legacy_status_alias: ${legacyStatuses.join("; ")}`,
    "впишите канонический статус: в 1.0 синоним станет ошибкой (флаг allow_legacy_status_aliases в .kanban/board.json)",
  );
} else {
  add("ok", "статусы", "все статусы карточек из закрытого словаря (9 значений)");
}

/* --- 2c. BOARD.md: внешний kanban_sync (ТЗ §5.3, #100) -------------------- */
// Плагин BOARD не генерирует: источник — `tools/kanban_sync.py` проекта. Здесь
// проверяем, что отчёт сходится с карточками (`--dir <доска> --check`) и что его не
// затёрли руками (снапшот `.kanban/.sync/board-snapshot.json`).
{
  const boardTool = findBoardSyncTool({ root: project, env: process.env });
  const boardText = readBoard(project);
  const firstLine = (text) => String(text ?? "").trim().split("\n").find((line) => line.trim() !== "") ?? "";
  if (!boardTool) {
    add("ok", "BOARD", "внешний kanban_sync не найден — этот проект BOARD.md не ведёт");
  } else if (boardTool.missing) {
    add(
      "fail",
      "BOARD",
      `внешний kanban_sync не найден по пути ${boardTool.missing}`,
      "поправьте путь: KANBAN_BOARD_SYNC=/путь/kanban_sync.py или tools/kanban_sync.py в корне доски",
    );
  } else if (boardText === null) {
    add("warn", "BOARD", "BOARD.md отсутствует", "пересоберите отчёт: bin/board-refresh.sh");
  } else {
    const check = await runBoardSync({ root: project, tool: boardTool, mode: "check", timeoutMs: 10000 });
    const diff = boardDiff(project);
    const meta = boardMetadata(project);
    if (check.timedOut) {
      add("fail", "BOARD", "kanban_sync --check не ответил за 10 с", "проверьте инструмент вручную");
    } else if (diff.available && diff.wiped) {
      add(
        "fail",
        "BOARD",
        `BOARD.md затёрт: снапшот ${diff.snapshotLines} строк → сейчас ${diff.present ? diff.lines : 0} (${diff.present ? diff.size : 0} Б)`,
        "верните отчёт генератором: bin/board-refresh.sh",
      );
    } else if (!check.ok) {
      add(
        "fail",
        "BOARD",
        `kanban_sync --check: расхождения с карточками (код ${check.code}): ${firstLine(check.stderr || check.stdout)}`,
        "пересоберите отчёт: bin/board-refresh.sh",
      );
    } else if (meta.titleEmpty) {
      // Метка «.» у корневой доски — нормальный вывод инструмента, поэтому
      // пустым заголовком считаем только «# BOARD —» без метки (warn, не fail).
      add("warn", "BOARD", "заголовок BOARD пуст («BOARD —» без метки)", "пересоберите отчёт: bin/board-refresh.sh");
    } else if (meta.ownersMissing.length > 0) {
      add(
        "warn",
        "BOARD",
        `в BOARD нет владельцев карточек: ${meta.ownersMissing.slice(0, 3).join(", ")}`,
        "пересоберите отчёт: bin/board-refresh.sh",
      );
    } else if (!snapshotWritable(project)) {
      // Снапшот — служебный файл; если `.kanban/.sync/` не в .gitignore, плагин
      // его не пишет (иначе untracked-файл в дереве), и детект затирания молчит.
      add(
        "warn",
        "BOARD",
        "снапшот BOARD не пишется: .kanban/.sync/ не в .gitignore — детект затирания выключен",
        "добавьте в .gitignore строку **/.kanban/.sync/ (для подкаталожных досок — обязательно)",
      );
    } else {
      add("ok", "BOARD", `kanban_sync --check: расхождений нет (${boardTool.path})`);
    }
  }
}

/* --- 2d. Архив карточек: физическое удаление запрещено (ТЗ §5.5, #096) ----- */
// Карточку можно снять только через `.kanban/archive/` (bin/task-archive.sh).
// Сравниваем git-историю с диском: исчезнувшая из HEAD карточка без архивной
// записи — физическое удаление, то есть потеря истории.
{
  const report = validateArchive(project);
  if (!report.tasksKnown) {
    add("ok", "архив", "git-история недоступна — физическое удаление карточек не проверяем");
  } else if (report.deleted.length > 0) {
    add(
      "fail",
      "архив",
      `карточки удалены без архива: ${report.deleted.map((id) => `#${id}`).join(", ")}`,
      'восстановите файл (git checkout HEAD -- .kanban/tasks/<id>.md) и снимите через bin/task-archive.sh <id> --reason "..."',
    );
  } else if (report.noReason.length > 0) {
    add(
      "warn",
      "архив",
      `в архивных записях нет причины или статуса dropped: ${report.noReason.map((id) => `#${id}`).join(", ")}`,
      "допишите archive_reason и status: dropped в .kanban/archive/<id>.md",
    );
  } else {
    add("ok", "архив", `архив в порядке: записей ${report.archived.length}, удалений без архива нет`);
  }
  if (report.untracked.length > 0) {
    add(
      "warn",
      "архив (git)",
      `архивные записи не в git: ${report.untracked.map((id) => `#${id}`).join(", ")}`,
      "закоммитьте .kanban/archive/, иначе истории не останется",
    );
  }
}

/* --- 2e. Дубли карточек: duplicate_card (ТЗ §5.6) ------------------------- */
// Один id у двух файлов в `.kanban/tasks` — ошибка: непонятно, какая карточка
// живая. Копии в рабочих деревьях и артефактных клонах дублями не считаются
// (это эхо ветки и мусор), поэтому проверяется только каталог карточек доски.
{
  const duplicates = findDuplicateCards(project);
  if (duplicates.duplicates.length > 0) {
    add(
      "fail",
      "дубли",
      `duplicate_card: ${duplicates.duplicates.map((item) => `#${item.id} (${item.files.join(", ")})`).join("; ")}`,
      'у двух карточек один id — переименуйте лишнюю (сменить id) или снимите её в архив: bin/task-move.sh <id> dropped --note "..."',
    );
  } else {
    add("ok", "дубли", `дублей карточек нет (проверено ${duplicates.checked})`);
  }
}

/* --- 2f. Tracker / YouTrack (ТЗ §5.7, #101) -------------------------------- */
// Токена у плагина нет: проверяем только то, что видно в карточках, —
// merged-карточки на доске, которая трекером пользуется, должны иметь tracker
// (не пусто и не «TBD»), иначе внешнему инструменту нечего ставить в Done.
{
  const cards = readBoardCards(project);
  if (cards === null) {
    add("ok", "tracker", "доски нет — tracker не проверяется");
  } else {
    const tracker = trackerIssues(cards);
    if (!tracker.usesTracker) add("ok", "tracker", "tracker не используется (ни у одной карточки нет поля tracker)");
    else if (tracker.issues.length > 0) {
      add(
        "warn",
        "tracker",
        tracker.issues.map((item) => item.message).join("; "),
        "внешний трекер: tools/validate_cards.py / set-tracker.py; плагин YouTrack-токен не хранит",
      );
    } else {
      add("ok", "tracker", `merged с tracker: ${tracker.merged}`);
    }
  }
}

/* --- 2g. Метрики и журнал событий (ТЗ §5.7, #101) ------------------------- */
{
  const metrics = readMetrics(project);
  if (!metrics) {
    add("ok", "метрики", "метрик ещё нет — bin/board-metrics.sh посчитает");
  } else {
    const issues = metricsIssues(metrics);
    if (issues.length > 0) {
      add("warn", "метрики", issues.join("; "), "разберите WIP/очередь/tracker; пересчитать: bin/board-metrics.sh");
    } else {
      add(
        "ok",
        "метрики",
        `WIP ${metrics.wip?.count ?? 0}/${metrics.wip?.limit ?? "?"}, очередь ${metrics.undelivered?.count ?? 0}, карточек ${metrics.cards?.total ?? 0}`,
      );
    }
  }
  const files = listEventFiles(project);
  if (files.length === 0) {
    add("ok", "события", "журнала событий ещё нет (.kanban/.events/)");
  } else {
    const last = lastEvent(project);
    add("ok", "события", `журнал: файлов ${files.length}, последнее ${last?.type ?? "—"}${last?.at ? ` (${last.at})` : ""}`);
  }
}

/* --- 3. Git ---------------------------------------------------------------- */
const insideGit = run("git", ["-C", project, "rev-parse", "--is-inside-work-tree"], project) === "true";
if (!insideGit) {
  add(
    "warn",
    "git",
    "проект не в git-репозитории",
    "задачи с worktree требуют git; для проб можно bin/task-new.sh --no-worktree",
  );
} else {
  const head = run("git", ["-C", project, "rev-parse", "--verify", "HEAD"], project);
  if (!head) {
    add("warn", "git", "в репозитории ещё нет коммитов", "сделайте первый коммит — worktree создаётся от HEAD");
  } else {
    add("ok", "git", `репозиторий, HEAD ${head.slice(0, 7)}`);
  }
  // Служебные файлы #101 (журнал событий, метрики, идемпотентность API) не
  // должны оставлять грязное дерево: проверяем, что они закрыты .gitignore.
  const ignored = (file) => {
    try {
      execFileSync("git", ["-C", project, "check-ignore", "-q", "--", file], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  const serviceFiles = [".kanban/.events/", ".kanban/.metrics.json", ".kanban/.api-requests.json"];
  const notIgnored = serviceFiles.filter((file) => !ignored(file));
  if (notIgnored.length === 0) {
    add("ok", "gitignore", "служебные события/метрики/API закрыты .gitignore");
  } else {
    add(
      "warn",
      "gitignore",
      `не игнорируются: ${notIgnored.join(", ")}`,
      "добавьте в .gitignore: **/.kanban/.events/, **/.kanban/.metrics.json, **/.kanban/.api-requests.json — иначе служебные файлы оставят грязное дерево",
    );
  }
}

/* --- 4. Протокол в проекте ------------------------------------------------- */
const protocol = [
  ["AGENTS.md", "правила ролей для агентов"],
  ["bin/task-new.sh", "создание задачи"],
  ["bin/task-move.sh", "переходы карточки"],
  ["bin/task-commit.sh", "слияние"],
  ["bin/board-status.sh", "состояние доски"],
  ["bin/node.sh", "поиск node"],
  [".kanban/tasks/README.md", "формат карточек"],
];
const missing = protocol.filter(([file]) => !exists(path.join(project, file))).map(([file]) => file);
if (missing.length === 0) {
  add("ok", "протокол", "bin/ + AGENTS.md + .kanban на месте");
} else {
  add(
    "warn",
    "протокол",
    `нет: ${missing.join(", ")}`,
    "bin/kanban-init.sh <проект> развернёт недостающее",
  );
}

/* --- 5. Установка плагина в профили ---------------------------------------- */
const profilesDir = path.join(DSH_HOME, "profiles");
const installed = [];
try {
  for (const name of fs.readdirSync(profilesDir)) {
    const manifest = readJson(path.join(profilesDir, name, "package.json"));
    if (!manifest) continue;
    const deps = manifest.dependencies ?? {};
    const bundles = manifest?.dsh?.profile?.bundles ?? [];
    if (deps["dsh-kanban"] || bundles.includes("dsh-kanban")) installed.push(name);
  }
} catch {
  /* профилей ещё нет */
}
if (installed.length > 0) {
  add("ok", "плагин", `установлен в профиль: ${installed.join(", ")}`);
} else {
  add(
    "fail",
    "плагин",
    `не найден ни в одном профиле (${profilesDir})`,
    "bin/install-kanban.sh desktop  (или web) и перезапустите DSH",
  );
}

/* --- 6. Профильный конфиг: где сторож ищет доски --------------------------- */
const patch = path.join(DSH_HOME, "cordis.patch.yml");
const patchText = exists(patch) ? fs.readFileSync(patch, "utf8") : "";
const projectReal = real(project);
if (patchText.includes(project) || patchText.includes(projectReal)) {
  add("ok", "конфиг", `${project} упомянут в ~/.dsh/cordis.patch.yml`);
} else {
  add(
    "warn",
    "конфиг",
    `проект не найден в ~/.dsh/cordis.patch.yml (boards/roots)`,
    `добавьте boards: ["${project}"] в строку ui-kanban и перезапустите DSH`,
  );
}

/* --- 7. Диагностика сторожа ------------------------------------------------- */
const diag = exists(DIAG_PATH) ? readJson(DIAG_PATH) : null;
if (!diag) {
  add(
    "fail",
    "сторож",
    `нет файла ${DIAG_PATH}`,
    "запущен ли DSH с плагином; после перезапуска файл появится сам",
  );
} else {
  if (diag.fatal) {
    add("fail", "сторож", `ошибка применения: ${String(diag.fatal).split("\n")[0]}`, "см. события в диагностике");
  } else {
    const boards = diag?.applied?.boards ?? diag?.applies?.at(-1)?.boards ?? 0;
    const watchers = diag?.applied?.watchers ?? 0;
    if (boards > 0) add("ok", "сторож", `досок: ${boards}, наблюдателей: ${watchers}`);
    else add("fail", "сторож", "apply был, но досок 0", "проверьте boards/roots в конфиге");
  }

  const heartbeat = diag.heartbeatAt ? Date.parse(diag.heartbeatAt) : 0;
  const ageSeconds = heartbeat ? Math.round((Date.now() - heartbeat) / 1000) : null;
  if (ageSeconds !== null && ageSeconds <= 120) {
    add("ok", "heartbeat", `${ageSeconds} с назад`);
  } else if (ageSeconds !== null) {
    add("warn", "heartbeat", `${ageSeconds} с назад — плагин мог остановиться`, "перезапустите DSH");
  }

  const watched = diag.watched ?? [];
  const watchedReal = watched.map((item) => real(item));
  const covered = watchedReal.some((item) => item === projectReal || projectReal.startsWith(item + path.sep));
  if (covered) {
    add("ok", "наблюдение", "проект входит в watched");
  } else {
    add(
      "warn",
      "наблюдение",
      `проекта нет в watched (${watched.length} досок)`,
      "проверьте boards/roots в ~/.dsh/cordis.patch.yml и перезапустите DSH",
    );
  }
}

/* --- 7b. Что DSH считает активным при закрытии (issue #081) ---------------- */
if (diag.host && diag.host.available) {
  const agents = Array.isArray(diag.host.agents) ? diag.host.agents : [];
  const jobs = Array.isArray(diag.host.jobs) ? diag.host.jobs : [];
  if (agents.length === 0 && jobs.length === 0) {
    add("ok", "активные задачи", "DSH не видит, что прерывать при закрытии");
  } else {
    const jobsByAgent = new Map();
    for (const job of jobs) {
      const key = String(job.agentId ?? "");
      if (!jobsByAgent.has(key)) jobsByAgent.set(key, []);
      jobsByAgent.get(key).push(job);
    }
    const parts = agents.map((agent) => {
      const own = jobsByAgent.get(String(agent.id ?? "")) || [];
      const labels = own
        .map((job) => `${job.kind}:${job.status}${job.label ? ` «${String(job.label).slice(0, 90)}»` : ""}`)
        .join(", ");
      return `сессия ${agent.id} (${agent.status}, очередь ${agent.nextTurn}/${agent.nextStep}${labels ? `; ${labels}` : ""})`;
    });
    add(
      "warn",
      "активные задачи",
      `DSH считает активными: ${parts.join("; ")}`,
      "это не обязательно фантом: у сессии может быть живой job (sleep/поллинг/долгая команда) — тогда закройте job или дождитесь; если jobs нет, а сессия «не работает» — фантомная активность (issue #081), смотрите host в диагностике",
    );
  }
}

/* --- 8. Карта ролей --------------------------------------------------------- */
const rolesFile = path.join(project, ".kanban", ".watcher-roles.json");
const roles = exists(rolesFile) ? readJson(rolesFile) : null;
const sessionIds = new Set();
const sessionRoot = path.join(DSH_HOME, "sessions");
try {
  for (const projectDir of fs.readdirSync(sessionRoot)) {
    const dir = path.join(sessionRoot, projectDir);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const entry of fs.readdirSync(dir)) {
      sessionIds.add(entry.replace(/^session-/, ""));
    }
  }
} catch {
  /* сессий ещё нет */
}
if (roles && Object.keys(roles).length > 0) {
  const bad = [];
  for (const [role, id] of Object.entries(roles)) {
    const uuid = String(id).replace(/^session-/, "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)) bad.push(`${role}: не session-id`);
    else if (!sessionIds.has(uuid)) bad.push(`${role}: сессия не найдена`);
  }
  // Карта ролей должна сходиться с пресетами сессий (ТЗ §5.4, #098): роль в
  // `.watcher-roles.json` — это сессия с этим пресетом, а не просто «какая-то».
  try {
    const check = checkRoleMap({ boardRoot: project, home: DSH_HOME });
    for (const item of check.mismatches) {
      const actual = item.actual === "" ? `«${item.preset}»` : item.actual;
      bad.push(`${item.role}: у сессии пресет ${actual}, а не ${item.role}`);
    }
  } catch {
    /* логи сессий не читаются — это не приговор карте */
  }
  if (bad.length === 0) add("ok", "роли", Object.keys(roles).join(", "));
  else add("warn", "роли", bad.join("; "), "пересоздайте роль с пресетом, поправьте .watcher-roles.json или строку плагина");
} else {
  add(
    "warn",
    "роли",
    "карта ролей пуста — наряды некому доставлять",
    "создайте 4 сессии с пресетами dispatcher/worker/reviewer/verifier",
  );
}

/* --- 9. Pending ------------------------------------------------------------- */
const pendingFile = path.join(project, ".kanban", ".watcher-pending.json");
const pending = exists(pendingFile) ? readJson(pendingFile) : null;
const pendingCount = pending && typeof pending === "object" ? Object.keys(pending).length : 0;
if (pendingCount === 0) add("ok", "pending", "недоставленных нарядов нет");
else {
  // Файловая очередь нарядов (#099): видно, что ждёт, почему и сколько попыток.
  const entries = Object.entries(pending).filter(([, item]) => item && typeof item === "object");
  const details = entries
    .slice(0, 5)
    .map(([key, item]) => {
      const card = item?.cardId ?? key;
      const kind = item?.lastStatus || "failed";
      const attempts = item?.attempts ?? 0;
      const error = String(item?.lastError ?? "").slice(0, 70);
      const next = item?.nextAttemptAt ? `, повтор ${String(item.nextAttemptAt).slice(11, 19)}Z` : "";
      return `#${card} (${kind}, попыток ${attempts}${error ? `, ${error}` : ""}${next})`;
    })
    .join("; ");
  const more = entries.length > 5 ? `; ещё ${entries.length - 5}` : "";
  add("warn", "pending", `${pendingCount} наряд(ов) в файловой очереди: ${details}${more}`, "agent-busy и временные ошибки сторож повторяет сам; причина видна в очереди и диагностике");
}

/* --- Отчёт ------------------------------------------------------------------ */
const summary = {
  ok: checks.filter((item) => item.level === "ok").length,
  warn: checks.filter((item) => item.level === "warn").length,
  fail: checks.filter((item) => item.level === "fail").length,
};

if (asJson) {
  console.log(JSON.stringify({ project, dshHome: DSH_HOME, checks, summary }, null, 2));
  process.exit(summary.fail > 0 ? 2 : summary.warn > 0 ? 1 : 0);
}

const marks = { ok: "✔", warn: "!", fail: "✘" };
const labels = { ok: "ok", warn: "warn", fail: "fail" };
console.log(`kanban doctor · ${project}`);
console.log(`DSH_HOME: ${DSH_HOME}`);
console.log("");
for (const item of checks) {
  console.log(`  ${marks[item.level]} ${labels[item.level].padEnd(4)}  ${item.name}: ${item.detail}`);
  if (item.fix && item.level !== "ok") console.log(`           → ${item.fix}`);
}
console.log("");
console.log(`Итог: ${summary.ok} ok, ${summary.warn} предупреждений, ${summary.fail} ошибок`);
process.exit(summary.fail > 0 ? 2 : summary.warn > 0 ? 1 : 0);
