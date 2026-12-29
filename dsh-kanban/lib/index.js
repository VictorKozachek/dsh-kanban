/**
 * Host-половина плагина `dsh-kanban`: сторож доски.
 *
 * Зачем: доска — это файлы, и роль узнаёт о работе, только когда ей напишут.
 * Сторож следит за `.kanban/tasks` и сам отправляет наряд в нужную сессию:
 * карточка вернулась в `in-progress` — будит исполнителя, ушла в `in-review` —
 * ревьювера, в `testing` — тестировщика, в `ready` — оркестратора.
 *
 * Сообщение в сессию отправляется тем же сервисом, которым пользуется GUI
 * (`sessionController.prompt`, режим `queue` — обычное сообщение в очередь,
 * занятая сессия его не теряет).
 *
 * Два случая, которые обязан закрыть сторож:
 *   1. переход — кто-то подвинул карточку, пока сторож работает;
 *   2. старт — карточка уже ждёт роль (её подвинули до запуска или пока сторож
 *      спал). Иначе карточка, застрявшая в `in-review`, так и висела бы молча.
 * От повторов при перезапусках спасает файл состояния: наряд помечается
 * отправленным для конкретной версии карточки (`id:status:updated`).
 *
 * Кроме переходов, сторож закрывает поток `backlog` (`./backlog-notices.js`):
 * асайн — карточка пришла в `todo` с владельцем — и пополнение — в `todo` стало
 * меньше `minTodo` из `.kanban/board.json`. Недобор будит оркестратора один раз
 * на состояние: файл состояния хранит ключ `board:refill:short`, пока `todo` не
 * доберёт до минимума.
 *
 * Доска собирается из нескольких источников: `.kanban/tasks` основного чекаута и
 * доски рабочих деревьев (`worktrees/*`, `.worktrees/*`) — открытая задача живёт
 * в своём дереве, и без обхода деревьев её переходы невидимы. Записи сливаются по
 * `id`: побеждает более свежий `updated`, при равенстве — копия из дерева (та же
 * семантика, что в клиентской половине). Если карточка живёт в дереве, текст
 * наряда указывает этот каталог: работать надо там.
 *
 * Конфиг (в строке плагина, `config`):
 *   boards: ["/путь/к/проекту"]      — где искать `.kanban/tasks`
 *   roles: { reviewer, verifier, dispatcher } — id сессий ролей
 * Без `boards` сторож выключен, без `roles` будит только владельцев карточек.
 *
 * Кроме сторожа, здесь поднимается командный канал клиент→хост
 * (`./card-actions.js`): GUI может попросить асайн карточки из `backlog` или
 * возврат в `backlog` из `todo`, а хост валидирует запрос и запускает
 * `bin/task-assign.sh` в корне доски. Канал — обычный Typert Remote в режиме
 * SRC: служба `kanbanCardActions` с методами `assign`/`unassign`. Подробности,
 * обоснование выбора канала и wire-контракт — в шапке `card-actions.js`.
 *
 * Браузерная половина (`./client`) от этой не зависят, поэтому вся обвязка
 * обёрнута в try/catch: сломанный сторож не должен уронить загрузку плагина.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { deliveryKey, isNewer, planNotices, snapshotCards, statusOptionsFromBoard } from "./watcher-core.js";
import {
  ASSIGNMENT_KIND,
  DEFAULT_MIN_TODO,
  REFILL_KEY,
  parseMinTodo,
  planAssignmentNotices,
  planRefillNotice,
} from "./backlog-notices.js";
import {
  NAMESPACE,
  registerCardActionsService,
  runAssignScript,
  sessionCwdFromContext,
} from "./card-actions.js";
import { registerChildrenService } from "./children.js";
import { registerBoardService } from "./board-service.js";
import { registerBoardSyncService } from "./board-sync-service.js";
import { registerRolePresets } from "./presets.js";
import { isIgnoredPath, isSessionId, pickBoardRoot } from "./watcher-core.js";
import { discoverBoards, isArtifactName } from "./board-ignore.js";
import { ROLES, checkRoleMapByMap, defaultHome, effectiveRoleMap, roleMismatchLines, roleOfPreset } from "./watcher-roles.js";
import {
  classifyPromptError,
  deliveryReason,
  deliverySettings,
  nextAttemptIso,
  retryDelayMs,
} from "./delivery-retry.js";
import { atomicWriteJson, mergeWatcherState, readWatcherState, stateTtlMs, updateJsonObject } from "./watcher-state.js";
import { resumeInterruptedSessions, resumeSettings } from "./resume.js";
import { appendEvent } from "./events.js";
import { readBoardCards } from "./board-cards.js";
import { trackerWarnings } from "./tracker.js";
import { writeMetrics as writeBoardMetrics } from "./metrics.js";
import { createApiServer } from "./api-server.js";
import { runStaleWatchdog, staleSettings } from "./stale.js";
import { syncOnce, syncSettings } from "./sync.js";
import { runAutostart } from "./autostart.js";

// ---------------------------------------------------------------------------
// Диагностика сторожа (issue #2): что видит host-половина и почему не доставляет
// наряды. Пишется в один файл вне досок (по умолчанию /tmp), поэтому не влияет
// ни на доски, ни на тесты набора; путь можно переопределить
// `DSH_KANBAN_DIAG_PATH`. Никогда не бросает: диагностика не может уронить сторож.
// ---------------------------------------------------------------------------
const DIAG_PATH = process.env.DSH_KANBAN_DIAG_PATH || "/tmp/dsh-kanban-watch.diag.json";
// Маркер загрузки модуля: файл появляется при импорте host-половины, ещё до apply.
// Если после обычного запуска маркера нет — плагин даже не импортировали (row);
// если маркер есть, а apply в диагностике нет — строка не активировалась.
try {
  fs.writeFileSync(
    `/tmp/dsh-kanban-plugin-loaded-${process.pid}.json`,
    JSON.stringify({
      pid: process.pid,
      ppid: process.ppid,
      at: new Date().toISOString(),
      cwd: process.cwd(),
      argv: process.argv.slice(0, 4),
    }),
  );
} catch {
  /* маркер не должен мешать загрузке */
}

const diagState = {
  pid: process.pid,
  startedAt: new Date().toISOString(),
  applyCount: 0,
  applies: [],
  config: null,
  watched: [],
  boards: [],
  events: [],
  fatal: null,
};
function diagWrite() {
  try {
    fs.writeFileSync(DIAG_PATH, JSON.stringify(diagState));
  } catch {
    /* диагностика не должна влиять на работу */
  }
}
function diag(patch) {
  try {
    Object.assign(diagState, patch);
    diagWrite();
  } catch {
    /* игнорируем */
  }
}
function diagEvent(entry) {
  try {
    diagState.events.push({ t: Date.now(), ...entry });
    if (diagState.events.length > 120) diagState.events.shift();
    diagWrite();
  } catch {
    /* игнорируем */
  }
}

/**
 * Сервисы, без которых плагин не стартует: `sessionController` — доставка нарядов
 * в сессию роли, `agentPresets` — реестр пресетов, куда плагин регистрирует
 * определения ролей (самолечение при обновлении профиля, #062). Оба живут в
 * `@deepseek-ai/dsh-web-app`, поэтому набор требований не изменился.
 */
export const inject = ["sessionController", "agentPresets"];
apply.inject = inject;

/**
 * Самопроверка командного канала: видит ли Gateway объявленные endpoint'ы.
 *
 * Запускается НЕ синхронно в `apply`: в момент загрузки плагина gateway может
 * быть ещё не смонтирован, и `claimsEndpoint` вернул бы false — в логе появился
 * бы ложный warn «не объявил», хотя канал работает. Поэтому проба идёт после
 * стартовой паузы (`catchUpMs`, как у стартового обхода сторожа), а сообщения
 * различают три состояния: «не проверено» (gateway не готов или не умеет
 * проверку), «endpoint не объявлен» и «видит endpoint».
 *
 * Уровни нарочно разные: «не проверено» — это `info` (нормальный ход событий, а
 * не поломка: оркестратор не должен принимать его за сбой), `warn` остаётся
 * только для настоящего «endpoint не объявлен».
 *
 * @param ctx - контекст плагина.
 */
function probeCardChannel(ctx) {
  const gateway = ctx.get?.("typertGateway");
  if (!gateway) {
    // `info`, а не `warn`: gateway может смонтироваться после пробы — это штатный
    // ход старта, и пугать оркестратора поломкой не нужно.
    log(ctx, "info", "канал асайна: не проверено — gateway ещё не готов (typertGateway не смонтирован)");
    return;
  }
  if (typeof gateway.claimsEndpoint !== "function") {
    log(ctx, "info", "канал асайна: не проверено — gateway не отдаёт claimsEndpoint");
    return;
  }
  let claimed = false;
  try {
    claimed = gateway.claimsEndpoint(`${NAMESPACE}/assign`) === true;
  } catch (error) {
    claimed = false;
  }
  if (claimed) {
    log(ctx, "info", `канал асайна: Gateway видит endpoint ${NAMESPACE}/assign`);
  } else {
    log(ctx, "warn", `канал асайна: gateway не объявил endpoint ${NAMESPACE}/assign — проверьте Typert-маркеры`);
  }
}

/**
 * Снимок задач Host-процесса, по которым DSH решает «есть что прерывать» при
 * закрытии (issue #081). Это НЕ карточки и не сессии из логов: `activeTasks` в
 * quit-inspection считается по live-агентам (`agents.list()`), их inbox-очередям
 * и jobs со статусом running/stopping. Если сессия «не работает», а закрытие
 * предупреждает — здесь будет видно, кто именно держит активность.
 */
function hostTaskSnapshot(ctx) {
  const result = { available: false, agents: [], jobs: [] };
  try {
    const agents = ctx.get?.("agents");
    if (!agents || typeof agents.list !== "function") return result;
    const live = agents.list() ?? [];
    result.available = true;
    for (const agent of live) {
      const nextTurn = agent?.inbox?.nextTurn?.length ?? 0;
      const nextStep = agent?.inbox?.nextStep?.length ?? 0;
      if (agent?.status === "running" || nextTurn > 0 || nextStep > 0) {
        result.agents.push({ id: agent?.id ?? null, status: agent?.status ?? null, nextTurn, nextStep });
      }
    }
    const jobs = ctx.get?.("jobs");
    if (jobs && typeof jobs.list === "function") {
      const seen = new Set();
      for (const agent of [void 0, ...live]) {
        try {
          for (const job of jobs.list(agent?.id) ?? []) {
            if (job?.status !== "running" && job?.status !== "stopping") continue;
            const key = String(job?.id ?? "");
            if (key && seen.has(key)) continue;
            if (key) seen.add(key);
            result.jobs.push({
              agentId: agent?.id ?? null,
              jobId: job?.id ?? null,
              kind: job?.kind ?? null,
              status: job?.status ?? null,
              label: String(job?.label ?? "").slice(0, 120),
            });
          }
        } catch {
          /* jobs может быть без конкретного агента */
        }
      }
    }
  } catch {
    /* сервисы могут быть не готовы на момент apply */
  }
  return result;
}

/** Пауза после события файловой системы: карточка пишется одним коммитом. */
const DEBOUNCE_MS = 400;

/** Пауза перед разбором «что уже ждёт роль»: дать профилю подняться. */
const CATCH_UP_MS = 2000;

/** Сколько доставок одновременно: не штурмуем десятки холодных сессий сразу. */
const DELIVERY_CONCURRENCY = 3;

/** Предел ожидания prompt: по нему наряд уходит в pending и повторяется позже. */
const DELIVER_TIMEOUT_MS = 15_000;

/** Предел ожидания cwd сессии (см. sessionCwdFromContext). */
const CWD_TIMEOUT_MS = 2_000;

/** Лог плагина: у cordis логгер может быть и функцией, и объектом. */
function log(ctx, level, message) {
  try {
    const logger = typeof ctx.logger === "function" ? ctx.logger("dsh-kanban") : ctx.logger;
    logger?.[level]?.(message);
  } catch {
    /* лог не должен мешать работе */
  }
}

/**
 * Каталоги рабочих деревьев задач внутри проекта: оба имени встречаются в
 * проекте (`worktrees` — основной, `.worktrees` — прежние раскладки).
 */
const WORKTREES_DIRS = ["worktrees", ".worktrees"];

/** Каталог карточек основного чекаута — единственный обязательный источник. */
function mainTasksDir(root) {
  return path.join(root, ".kanban", "tasks");
}

/**
 * Источники снимка доски: основной чекаут и доски рабочих деревьев.
 *
 * Открытая задача живёт в своём дереве (`worktrees/<id>`, где своя копия
 * `.kanban/tasks` из ветки задачи), поэтому без обхода деревьев её переходы для
 * сторожа невидимы. Манифест `.kanban/worktrees.json` (деревья за пределами
 * проекта) здесь не читается — это отдельная задача.
 *
 * @param root - корень проекта из `config.boards`.
 * @returns Список `{ dir, worktree, cardFile }`; `worktree` — путь дерева
 *   относительно корня проекта, `null` — основная доска; `cardFile` — единственный
 *   файл, который в этом источнике считается живой карточкой задачи (пусто —
 *   читать все).
 */
function boardSources(root) {
  const sources = [{ dir: mainTasksDir(root), worktree: null, cardFile: "" }];
  for (const trees of WORKTREES_DIRS) {
    let names;
    try {
      names = fs.readdirSync(path.join(root, trees));
    } catch {
      continue; // деревьев этого вида нет — обычное дело
    }
    for (const name of names) {
      // Артефактный каталог в `worktrees/` (клон, `.review-*`) — не дерево задачи.
      if (isArtifactName(name)) continue;
      const dir = path.join(root, trees, name, ".kanban", "tasks");
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
      } catch {
        continue; // не дерево (файл, мусор) или исчезло между обходом и проверкой
      }
      // Дерево ветвится от основной ветки и наследует все карточки, поэтому живая
      // карточка задачи — только одноимённая с деревом. Остальные копии — эхо
      // основной ветки, и приписывать им чужое дерево нельзя (иначе наряд позовёт
      // править чужую задачу в чужой ветке). То же правило в клиентской половине
      // (`lib/client.js`) и в `bin/board-status.mjs`.
      sources.push({ dir, worktree: `${trees}/${name}`, cardFile: `${name}.md` });
    }
  }
  return sources;
}

/**
 * Каталоги, события в которых могут изменить снимок: сама доска, доски деревьев
 * и родительские `worktrees/` — по ним видно появление и удаление дерева.
 *
 * Если каталога деревьев ещё нет, следим за корнем проекта: так замечается его
 * создание, иначе первое дерево появилось бы без единого события и сторож узнал
 * бы о нём только при следующем переходе в основной доске. Событий от корня
 * немного (только создание и удаление записей в нём), а обход по ним дешёвый и
 * дедуплицированный.
 */
function watchDirs(root) {
  const dirs = new Set([mainTasksDir(root)]);
  for (const source of boardSources(root)) dirs.add(source.dir);
  for (const trees of WORKTREES_DIRS) {
    const parent = path.join(root, trees);
    try {
      if (fs.statSync(parent).isDirectory()) {
        dirs.add(parent);
        continue;
      }
    } catch {
      /* деревьев этого вида пока нет */
    }
    dirs.add(root);
  }
  return dirs;
}

/**
 * Прочитать карточки каталога; `null` — каталог недоступен.
 *
 * @param dir - каталог карточек.
 * @param cardFile - читать только этот файл (доска рабочего дерева), пусто — все.
 */
function readCards(dir, cardFile = "") {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    if (cardFile !== "" && name !== cardFile) continue;
    try {
      entries.push([name, fs.readFileSync(path.join(dir, name), "utf8")]);
    } catch {
      /* файл исчез между чтением каталога и файла — не беда */
    }
  }
  return entries;
}

/**
 * Поле `worktree` из front matter карточки.
 *
 * Ядро (`watcher-core.js`, `FIELDS`) его не читает: там карточка нужна только для
 * решения «кого будить». Тексту наряда оно нужно — карточка открытой задачи живёт
 * в рабочем дереве, и исполнителю надо знать, откуда работать.
 */
function worktreeField(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return "";
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "---") break;
    const match = /^worktree:[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[1].trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    return value;
  }
  return "";
}

/**
 * Путь рабочего дерева для текста наряда: относительный, если дерево внутри
 * проекта (так наряд читаемее), иначе как записан в карточке.
 */
function displayWorktree(root, value) {
  const raw = String(value ?? "").trim();
  if (raw === "") return "";
  const relative = path.relative(root, path.resolve(root, raw));
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join("/");
  }
  return raw;
}

/**
 * Снять слитый снимок доски; `null` — каталога карточек основного чекаута нет.
 *
 * Слияние по id карточки: побеждает более свежий `updated`, при равенстве —
 * копия из рабочего дерева. Та же семантика, что в клиентской половине
 * (`lib/client.js`). Нечитаемый каталог, пропавший файл, удалённое дерево —
 * пропускаем: доска обязана пережить уборку дерева.
 *
 * @param root - корень проекта.
 * @returns Снимок `id → карточка` с полями `source` и `worktree`.
 */
function readSnapshot(root) {
  const merged = new Map();
  let found = false;
  const statusOptions = readStatusOptions(root);
  for (const source of boardSources(root)) {
    const entries = readCards(source.dir, source.cardFile);
    if (entries === null) continue;
    // Без основного каталога доски нет — сторож по ней не запускается. Рабочее
    // дерево, наоборот, могло исчезнуть: это норма, а не повод молчать.
    if (source.worktree === null) found = true;
    const fields = new Map();
    for (const [name, text] of entries) {
      fields.set(name.replace(/\.md$/, ""), worktreeField(text));
    }
    const liveId = source.cardFile ? source.cardFile.replace(/\.md$/, "") : "";
    for (const [id, card] of snapshotCards(entries, statusOptions)) {
      // В рабочем дереве живая карточка — ровно та, что названа каталогом: файл с
      // чужим `id` внутри (испорченная копия) не должен приписать карточке чужое
      // дерево, иначе наряд позовёт править чужую задачу в чужой ветке.
      if (liveId && String(card.id) !== liveId) continue;
      card.source = source.worktree ? "worktree" : "main";
      card.worktree = source.worktree ?? displayWorktree(root, fields.get(id) ?? "");
      const current = merged.get(card.id);
      if (!current || isNewer(card, current)) merged.set(card.id, card);
    }
  }
  // Закрытый словарь: неизвестный статус и легаси-синоним должны быть видны в
  // диагностике (владелец просил лог/событие), но не спамить на каждом обходе.
  for (const card of merged.values()) {
    if (card.statusError) reportStatusOnce(root, card, "unknown-status", card.statusError.code, card.statusError.message);
    if (card.statusWarning) reportStatusOnce(root, card, "legacy-status-alias", card.statusWarning.code, card.statusWarning.hint || card.statusWarning.raw);
  }
  return found ? merged : null;
}

/** Настройки разбора статусов доски: флаг из `.kanban/board.json` (default true). */
function readStatusOptions(root) {
  try {
    return statusOptionsFromBoard(JSON.parse(fs.readFileSync(path.join(String(root), ".kanban", "board.json"), "utf8")));
  } catch {
    return statusOptionsFromBoard(null);
  }
}

/** Один и тот же статус одной карточки — одно событие диагностики на процесс. */
const reportedStatuses = new Set();
function reportStatusOnce(root, card, step, code, detail) {
  const key = `${root}:${card.id}:${code}:${String(detail ?? "")}`;
  if (reportedStatuses.has(key)) return;
  reportedStatuses.add(key);
  diagEvent({ board: String(root), step, card: card.id ?? null, status: card.unknownStatus ?? card.rawStatus ?? null, code: code ?? null, detail: String(detail ?? "") });
}

function loadState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveState(file, state) {
  try {
    // Атомарно: временный файл + rename. Недописанный файл состояния сломал бы
    // «какие наряды уже доставлены» при следующем чтении.
    atomicWriteJson(file, state);
  } catch {
    /* состояние — подсказка, а не источник правды: не сохранилось, переживём */
  }
}

/**
 * Прочитать минимум карточек в `todo` из `.kanban/board.json`.
 *
 * Файла нет или он битый — считаем `DEFAULT_MIN_TODO` (1): доска обязана
 * работать и без конфига.
 */
function readMinTodo(file) {
  try {
    return parseMinTodo(fs.readFileSync(file, "utf8"));
  } catch {
    return DEFAULT_MIN_TODO;
  }
}

/**
 * Текст наряда: если карточка живёт в рабочем дереве, к нему дописывается путь
 * дерева — исполнитель и ревьювер должны работать там, а не в основном чекауте
 * (в основном чекауте копия карточки старая, а файлы задачи — в дереве).
 *
 * Наряд о слиянии — исключение: он адресован оркестратору, а `bin/task-commit.sh`
 * из рабочего дерева задачи отказывается работать и просит основной чекаут.
 *
 * Решение о том, кого будить, остаётся в ядре (`watcher-core.js`): здесь только
 * текст.
 */
function noticeText(item) {
  if (item?.kind === "merge") return item.text;
  const dir = String(item?.worktree ?? "");
  if (dir === "") return item.text;
  return `${item.text}\n\nКарточка в ${dir} — работай там: команды выполняй из этого каталога.`;
}

/** Файл автокарты ролей — рядом с состоянием сторожа, в `.gitignore`. */
const ROLES_FILE = ".watcher-roles.json";

/** Файл недоставленных нарядов: их повторяем при следующем старте профиля. */
const PENDING_FILE = ".watcher-pending.json";

/** Семафор доставок: `acquire`/`release`, лимит параллельных попыток. */
function createDeliveryGate(limit) {
  let active = 0;
  const queue = [];
  return {
    async acquire() {
      if (active < limit) {
        active += 1;
        return;
      }
      await new Promise((resolve) => queue.push(resolve));
    },
    release() {
      const next = queue.shift();
      if (next) next();
      else active -= 1;
    },
  };
}

/**
 * Включить сторож: по одному наблюдению на каждый корень из конфига.
 *
 * @param ctx - контекст плагина.
 * @param config - `{ boards, roles }` из строки плагина.
 */
export function apply(ctx, config = {}) {
  /** Пульс применения: объявлен до первого использования (TDZ в ESM). */
  let heartbeatTimer = null;
  /** Состояние жизни плагина: флаг должен быть объявлен до таймеров/heartbeat. */
  let disposed = false;
  diagState.applyCount += 1;
  const applyRecord = { at: new Date().toISOString(), apply: diagState.applyCount, error: null };
  diagState.applies.push(applyRecord);
  if (diagState.applies.length > 10) diagState.applies.shift();
  diag({ config: { boards: config?.boards ?? null, roots: config?.roots ?? null }, events: [], boards: [] });
  // Пульс: если процесс жив, а apply «завис»/не дошёл — видно по heartbeatAt.
  // Интервал настраивается для тестов; `disposed` объявлен выше — таймер живёт
  // вне try и не должен падать с ReferenceError (issue #3, регрессия 7bdcd86).
  const heartbeatMs = Number.isFinite(config?.heartbeatMs) && config.heartbeatMs > 0 ? Number(config.heartbeatMs) : 20000;
  heartbeatTimer = setInterval(() => {
    if (disposed) return;
    // issue #081: снимок того, что DSH считает активным при закрытии.
    diag({ heartbeatAt: new Date().toISOString(), host: hostTaskSnapshot(ctx) });
  }, heartbeatMs);
  heartbeatTimer.unref?.();
  try {
    const boards = Array.isArray(config?.boards) ? config.boards : [];
    const configuredRoles = config?.roles && typeof config.roles === "object" ? config.roles : {};
    /** Корни, под которыми сторож ищет доски каждого воркспейса. */
    const roots = Array.isArray(config?.roots) ? config.roots.map((entry) => path.resolve(String(entry))) : [];
    /** Исключения обхода: клоны/эксперименты (`tmp/**`), чужие каталоги. */
    const ignorePaths = Array.isArray(config?.ignore) ? config.ignore.map(String) : [];
    /** Все наблюдаемые доски: явные `boards` + найденные под `roots` (минус ignore). */
    const watchedBoards = () => {
      const set = new Set();
      for (const entry of boards) {
        const dir = path.resolve(String(entry && typeof entry === "object" ? entry.path : entry));
        if (!isIgnoredPath(dir, ignorePaths)) set.add(dir);
      }
      for (const root of roots) {
        for (const found of discoverBoards(root, 6, ignorePaths)) set.add(path.resolve(found));
      }
      return [...set];
    };
    /** Корни наблюдаемых досок: наряд и роль не должны пересекать эту границу. */
    const boardRoots = () => watchedBoards();
    /** Корень доски, внутри которого лежит каталог; null — вне наблюдаемых досок. */
    // Самый глубокий подходит лучше любого родительского: доски бывают
    // вложенными, иначе наряды дочерних досок теряются (issue #2).
    const boardRootOf = (cwd) => pickBoardRoot(boardRoots(), cwd);

    /** Событие журнала доски (#101): ошибка журнала не должна ломать доставку. */
    const boardEvent = (root, event) => {
      try {
        appendEvent(root, event);
      } catch (error) {
        diagEvent({ board: String(root), step: "event-failed", type: event?.type ?? "", error: String(error?.message ?? error) });
      }
    };

    /** Метрики доски (#101): `.kanban/.metrics.json`, отложенно (debounce 500 мс). */
    const refreshMetrics = (root) => {
      if (disposed || root === undefined || root === null || root === "") return;
      const key = String(root);
      if (metricsTimers.has(key)) return;
      const timer = setTimeout(() => {
        metricsTimers.delete(key);
        timers.delete(timer);
        if (disposed) return;
        try {
          const metrics = writeBoardMetrics(key);
          diagEvent({ board: key, step: "metrics", total: metrics.cards?.total ?? 0, wip: metrics.wip?.count ?? 0, undelivered: metrics.undelivered?.count ?? 0 });
        } catch (error) {
          diagEvent({ board: key, step: "metrics-failed", error: String(error?.message ?? error) });
        }
      }, 500);
      metricsTimers.set(key, timer);
      timers.add(timer);
    };

    /**
     * Состояние жизни плагина. `disposed` — единый флаг: выставляется в начале
     * dispose, после него никакие обработчики (события файловой системы, тики,
     * доставки, асайны из GUI) не создают новых таймеров, наблюдателей и
     * процессов, а уже созданные закрываются. Объявлен в начале apply: heartbeat
     * (диагностика) живёт вне `try` и тоже проверяет этот флаг.
     */
    /** Жизнь плагина: по dispose отменяет дочерние процессы bin/task-assign.sh. */
    const lifetime = new AbortController();
    /** In-flight доставки: у каждой свой signal, по dispose все отменяются. */
    const controllers = new Set();
    /** Все живые fs.watch всех досок: закрываются на dispose. */
    const watchers = [];
    /** Актуальные таймеры (стартовые обходы доски, debounce): снимаются на dispose. */
    const timers = new Set();
    /** Ожидания backoff между повторами: по dispose будим, чтобы цикл доставки завершился. */
    const retryWaits = new Set();
    /** Функции тика файловой очереди по доскам (заполняются при обходе досок). */
    const retryBoards = [];
    /** Отложенная запись метрик по доскам (debounce): не пишем на каждый тик. */
    const metricsTimers = new Map();
    /** Таймер самопроверки канала. */
    let channelProbe = null;
    /** Регистрация службы канала: снимаем её сами, не надеясь на порядок unload. */
    let channelRegistration = null;
    /** Регистрация службы обзора дочерних досок (#059): снимается там же, где канал. */
    let boardRegistration = null;
let childrenRegistration = null;
    /** Регистрация службы BOARD (#100): кнопка пересборки отчёта. */
    let boardSyncRegistration = null;
    /** Loopback HTTP API доски (#101): сервер, если включён строкой плагина. */
    let apiRegistration = null;

    /**
     * Единый cleanup плагина: отмена доставок и детей, закрытие наблюдателей и
     * таймеров, снятие службы канала.
     *
     * Тело одно, вызывается идемпотентно: `disposed`-флаг гасит повторные
     * вызовы, поэтому cleanup можно безопасно повесить на оба механизма.
     */
    const cleanup = () => {
      // Идемпотентность: повторный вызов (два механизма ниже, либо cordis позвал
      // дважды) ничего не ломает, а после флага ни один обработчик не воскресит
      // ресурсы.
      if (disposed) return;
      disposed = true;

      // 1. Отменяем всё, что ещё может работать: дочерние процессы канала и
      //    in-flight наряды. prompt получает aborted-сигнал и снимает сообщение
      //    из очереди сессии.
      try {
        lifetime.abort();
      } catch {
        /* уже отменён */
      }
      for (const controller of controllers) {
        try {
          controller.abort();
        } catch {
          /* уже отменён */
        }
      }
      controllers.clear();

      // 2. Закрываем наблюдателей и снимаем таймеры: после dispose новых не будет.
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          /* уже закрыт */
        }
      }
      watchers.length = 0;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const finish of retryWaits) {
        try {
          finish();
        } catch {
          /* ожидание уже завершено */
        }
      }
      retryWaits.clear();
      if (channelProbe !== null) {
        clearTimeout(channelProbe);
        channelProbe = null;
      }
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }

      // API доски (#101): закрываем loopback-сервер, чтобы порт не висел.
      try {
        void apiRegistration?.close?.();
      } catch (error) {
        log(ctx, "warn", `API доски не остановился: ${error?.message ?? error}`);
      }
      apiRegistration = null;
      metricsTimers.clear();

      // 3. Снимаем службу канала. cordis снимает службу вместе с файбером
      //    плагина, но явный disposer делает это предсказуемо и идемпотентно.
      try {
        void channelRegistration?.dispose?.();
      } catch (error) {
        log(ctx, "warn", `канал асайна не снялся: ${error?.message ?? error}`);
      }
      channelRegistration = null;
      try {
        void boardRegistration?.dispose?.();
    childrenRegistration?.dispose?.();
      } catch (error) {
        log(ctx, "warn", `служба обзора детей не снялась: ${error?.message ?? error}`);
      }
      childrenRegistration = null;
      try {
        void boardSyncRegistration?.dispose?.();
      } catch (error) {
        log(ctx, "warn", `служба BOARD не снялась: ${error?.message ?? error}`);
      }
      boardSyncRegistration = null;
    };

    // Регистрация cleanup — через `ctx.effect`: cordis вызывает возвращённый
    // disposer при выгрузке файбера плагина, а это и есть настоящий путь
    // shutdown. Событие `dispose` cordis НЕ эмитит (нашёл харнесс #052: старый
    // `ctx.on("dispose", ...)` не сработал ни разу, и весь cleanup был мёртвым
    // кодом). Слушатель ниже оставлен для хостов и тестов, которые эмитят это
    // событие сами; повторный вызов гасит флаг `disposed`.
    ctx.effect?.(() => cleanup, "dsh-kanban: dispose");
    ctx.on?.("dispose", cleanup);

    // Самолечение пресетов ролей (#062, issue #1): определения регистрирует сам
    // плагин, а не профильный патч bin/install-presets.sh. Обновление или сброс
    // профиля больше не «снимает» пресеты: id в логах сессий сохранены, сессии
    // открываются без пересоздания. Дубликаты с legacy-строками профиля — норма,
    // плагин пропускает их с предупреждением; выгрузка снимает определения.
    ctx.effect?.(() => {
      let dispose = null;
      let disposed = false;
      const ready = registerRolePresets({
        agentPresets: ctx.get?.("agentPresets"),
        log: (level, message) => log(ctx, level, message),
      })
        .then((result) => {
          dispose = result.dispose;
          if (disposed) void dispose();
          return result;
        })
        .catch((error) => {
          log(ctx, "warn", `пресеты ролей: регистрация упала: ${error?.message ?? error}`);
          return null;
        });
      void ready;
      return () => {
        disposed = true;
        void ready.then(() => (dispose ? dispose() : undefined));
      };
    }, "dsh-kanban: role presets");

    // Командный канал клиент→хост: асайн `backlog → todo` и возврат `todo →
    // backlog` из GUI. Регистрируется даже без сторожевых `boards`: без них
    // канал просто отказывает «сессия не привязана к доске», и это понятнее
    // ошибки «endpoint не найден» на стороне клиента.
    try {
      channelRegistration = registerCardActionsService(ctx, {
        boards: watchedBoards(),
        snapshot: readSnapshot,
        resolveSessionCwd: (sessionId) => sessionCwdFromContext(ctx, sessionId),
        runScript: runAssignScript,
        // Сигнал жизни плагина: по dispose начатые асайны отменяются вместе с
        // дочерним `bin/task-assign.sh`, а новые не стартуют.
        signal: lifetime.signal,
        log: (level, message) => log(ctx, level, message),
      });
    } catch (error) {
      log(ctx, "warn", `канал асайна не поднялся: ${error?.message ?? error}`);
    }

    // Обзор дочерних досок (#059): только чтение манифеста `.kanban/children.json`
    // из каталога сессии. Регистрируется независимо от `boards`/`roots`: обзору
    // конфиг сторожа не нужен, только каталог сессии.
    try {
      boardRegistration = registerBoardService(ctx, {
        resolveSessionCwd: (sessionId) => sessionCwdFromContext(ctx, sessionId),
        roleWarnings: (cwd) => {
          try {
            // В службу приходит cwd сессии — это может быть её рабочее дерево
            // (`worktrees/NNN`), а карта ролей лежит в корне доски. Резолвим тем же
            // boardRootOf, что и сторож.
            const root = boardRootOf(cwd) ?? cwd;
            const lines = roleMismatchLines(roleCheckFor(root));
            // Файловая очередь нарядов (#099) — видимый статус доставки на доске:
            // сколько нарядов ждёт, почему и сколько попыток.
            const queued = Object.values(loadState(path.join(String(root), ".kanban", PENDING_FILE))).filter(
              (item) => item && typeof item === "object",
            );
            if (queued.length > 0) {
              const kinds = {};
              for (const item of queued) {
                const kind = String(item.lastStatus || "failed");
                kinds[kind] = (kinds[kind] ?? 0) + 1;
              }
              const summary = Object.entries(kinds)
                .map(([kind, count]) => `${kind}: ${count}`)
                .join(", ");
              const sample = queued
                .slice(0, 2)
                .map((item) => `#${item.cardId ?? "?"} (попыток ${item.attempts ?? 1}${item.lastError ? `, ${String(item.lastError).slice(0, 60)}` : ""})`)
                .join("; ");
              lines.push(`файловая очередь нарядов: ${queued.length} (${summary}); ${sample}`);
            }
            // YouTrack-расхождение (#101): merged без tracker на доске, которая
            // трекером пользуется (внешний инструмент не поставит State=Done).
            try {
              const cards = readBoardCards(root);
              if (cards) lines.push(...trackerWarnings(cards));
            } catch {
              /* метрики/трекер — подсказка, не повод ломать чтение доски */
            }
            return lines;
          } catch {
            return [];
          }
        },
      });
    } catch (error) {
      log(ctx, "warn", `служба batch-доски не поднялась: ${error?.message ?? error}`);
    }

    try {
      childrenRegistration = registerChildrenService(ctx, {
        resolveSessionCwd: (sessionId) => sessionCwdFromContext(ctx, sessionId),
        log: (level, message) => log(ctx, level, message),
      });
    } catch (error) {
      log(ctx, "warn", `служба обзора детей не поднялась: ${error?.message ?? error}`);
    }

    // Кнопка «BOARD» (#100): пересборка внешним `kanban_sync` и сверка снапшотом.
    // Плагин BOARD не генерирует — вызывает инструмент проекта, если он есть.
    try {
      boardSyncRegistration = registerBoardSyncService(ctx, {
        resolveSessionCwd: (sessionId) => sessionCwdFromContext(ctx, sessionId),
        resolveBoardRoot: (cwd) => boardRootOf(cwd),
        config: { boardSync: config?.boardSync ?? "" },
        log: (level, message) => log(ctx, level, message),
      });
    } catch (error) {
      log(ctx, "warn", `служба BOARD не поднялась: ${error?.message ?? error}`);
    }

    // Эффективные карты ролей: на каждую доску своя, чтобы ревьювер одного
    // воркспейса не обслуживал карточки другого. Ручные id из конфига главнее.
    const rolesByRoot = new Map();
    const rolesFor = (root) => {
      const key = String(root);
      if (!rolesByRoot.has(key)) rolesByRoot.set(key, { ...configuredRoles });
      return rolesByRoot.get(key);
    };

    /**
     * Сверка карты ролей с пресетами сессий (их логи читаются с диска).
     * Кеш на 15 с: `checkRoleMap` распаковывает zstd-логи, а спрашивают её и
     * обходы доски, и каждый запрос доски из GUI.
     */
    const dshHome = defaultHome();
    const roleCheckCache = new Map();
    const roleCheckFor = (root) => {
      let map = {};
      let manual = [];
      try {
        ({ map, manual } = effectiveRoleMap({ boardRoot: root, configured: configuredRoles }));
      } catch {
        return { ok: true, map: {}, manual: [], mismatches: [], unverified: [] };
      }
      // Ключ — по содержимому карты, а не по доске: в большом проекте десятки
      // досок ссылаются на одни и те же сессии ролей и получают один результат.
      const key = `${JSON.stringify(map)}|${JSON.stringify(manual)}|${dshHome}`;
      const now = Date.now();
      const cached = roleCheckCache.get(key);
      if (cached && now - cached.at < 15000) return cached.result;
      let result;
      try {
        // Пресеты сессий читаются с общим кешем по mtime/размеру лога
        // (`presetOfLog`), поэтому лог большого диспетчера декодируется один раз.
        result = checkRoleMapByMap({ map, manual, home: dshHome });
      } catch (error) {
        result = { ok: true, map, manual, mismatches: [], unverified: [], error: String(error?.message ?? error) };
      }
      roleCheckCache.set(key, { at: now, result });
      return result;
    };
    /**
     * Отчёт о расхождениях — агрегированный. В большом проекте десятки досок с
     * разными картами: событие/строка на доску вытесняют диагностику старта.
     * Одно событие `roles-mismatch` (сколько досок, какие роли/пресеты) и одна
     * строка warn на набор; повтор — только когда набор изменился.
     */
    const rolePending = new Set();
    let roleFlushTimer = null;
    let roleReportSignature = "";
    const flushRoleReport = () => {
      roleFlushTimer = null;
      if (disposed) return;
      const roots = [...rolePending];
      rolePending.clear();
      if (roots.length === 0) return;
      const mismatches = new Map();
      const unverified = new Map();
      let boardsWithMismatch = 0;
      let boardsUnverified = 0;
      for (const root of roots) {
        let result;
        try {
          result = roleCheckFor(root);
        } catch {
          continue;
        }
        if ((result.mismatches ?? []).length > 0) boardsWithMismatch += 1;
        if ((result.unverified ?? []).length > 0) boardsUnverified += 1;
        for (const item of result.mismatches ?? []) {
          const key = `${item.role}|${item.sessionId}|${item.preset}|${item.actual}|${item.manual}`;
          const entry = mismatches.get(key) ?? {
            role: item.role,
            session: item.sessionId,
            preset: item.preset ?? "",
            expected: item.role,
            actual: item.actual ?? "",
            manual: item.manual === true,
            boards: 0,
          };
          entry.boards += 1;
          mismatches.set(key, entry);
        }
        for (const item of result.unverified ?? []) {
          const key = `${item.role}|${item.sessionId}`;
          const entry = unverified.get(key) ?? { role: item.role, session: item.sessionId, boards: 0 };
          entry.boards += 1;
          unverified.set(key, entry);
        }
      }
      // Сигнатура — набор различных расхождений, без счётчиков досок: повторная
      // сверка того же набора (например, после доставки наряда по одной доске)
      // не должна слать новое событие и строку в лог.
      const signature = JSON.stringify([
        [...mismatches.keys()].sort(),
        [...unverified.keys()].sort(),
      ]);
      if (signature === roleReportSignature) return;
      roleReportSignature = signature;
      if (mismatches.size > 0) {
        const items = [...mismatches.values()];
        diagEvent({
          step: "roles-mismatch",
          boards: boardsWithMismatch,
          total: items.length,
          mismatches: items.slice(0, 20),
        });
        const sample = roleMismatchLines({ mismatches: items.slice(0, 3) });
        const more = items.length > 3 ? `; ещё ${items.length - 3}` : "";
        log(ctx, "warn", `карта ролей расходится с пресетами: досок ${boardsWithMismatch}, позиций ${items.length}: ${sample.join("; ")}${more}`);
      }
      if (unverified.size > 0) {
        diagEvent({
          step: "roles-unverified",
          boards: boardsUnverified,
          total: unverified.size,
          roles: [...unverified.values()].slice(0, 20),
          detail: "лог сессии не найден или в нём нет пресета — не проверено",
        });
      }
    };
    const reportRoleMismatches = (root) => {
      if (root === undefined || root === null || root === "") return;
      rolePending.add(String(root));
      if (roleFlushTimer || disposed) return;
      roleFlushTimer = setTimeout(flushRoleReport, 50);
      timers.add(roleFlushTimer);
    };

    /**
     * Сверка карт ролей после старта — вне apply. Десятки досок с разными
     * картами читают логи сессий; синхронная проверка в apply блокировала бы
     * запуск плагина. Идёт по одной доске с уступками циклу событий и только
     * агрегирует результат в отчёт.
     */
    let roleAuditTimer = null;
    const auditRoleMaps = (roots) => {
      if (disposed || roots.length === 0) return;
      let index = 0;
      const step = () => {
        roleAuditTimer = null;
        if (disposed) return;
        const started = Date.now();
        while (index < roots.length && Date.now() - started < 20) {
          const root = roots[index++];
          try {
            const result = roleCheckFor(root);
            if ((result.mismatches ?? []).length > 0 || (result.unverified ?? []).length > 0) {
              rolePending.add(String(root));
            }
          } catch {
            /* сверка — подсказка, не должна ронять сторож */
          }
        }
        if (index < roots.length) {
          roleAuditTimer = setTimeout(step, 0);
          timers.add(roleAuditTimer);
        } else if (rolePending.size > 0) {
          flushRoleReport();
        }
      };
      roleAuditTimer = setTimeout(step, roleAuditDelayMs);
      timers.add(roleAuditTimer);
    };
    // Паузы настраиваются: тесты доставки берут короткие, живой профиль — обычные.
    // TTL ключей состояния сторожа (`.watcher-state.json`): старые ключи не копятся
    // вечно. Дни — из `stateTtlDays`, по умолчанию 14.
    const stateTtl = stateTtlMs(config);
    // Политика доставки: agent-busy — не fail, ретраи с backoff, файловая очередь.
    const deliveryPolicy = deliverySettings(config);
    // Ленивая сверка карт ролей запускается после старта (не в apply).
    const roleAuditDelayMs = Number.isFinite(config?.roleAuditDelayMs) && config.roleAuditDelayMs >= 0 ? Number(config.roleAuditDelayMs) : 2000;
    const debounceMs = Number.isFinite(config?.debounceMs) ? Number(config.debounceMs) : DEBOUNCE_MS;
    const catchUpMs = Number.isFinite(config?.catchUpMs) ? Number(config.catchUpMs) : CATCH_UP_MS;
    const deliveryConcurrency = Number.isFinite(config?.deliveryConcurrency) && config.deliveryConcurrency > 0 ? Math.floor(config.deliveryConcurrency) : DELIVERY_CONCURRENCY;
    const deliverTimeoutMs = Number.isFinite(config?.deliverTimeoutMs) && config.deliverTimeoutMs > 0 ? Number(config.deliverTimeoutMs) : DELIVER_TIMEOUT_MS;
    const cwdTimeoutMs = Number.isFinite(config?.cwdTimeoutMs) && config.cwdTimeoutMs > 0 ? Number(config.cwdTimeoutMs) : CWD_TIMEOUT_MS;
    /** Один семафор на весь плагин: лимит держится по всем доскам сразу. */
    const deliveryGate = createDeliveryGate(deliveryConcurrency);

    /** Пауза backoff: обычный таймер, но по dispose будится и цикл доставки выходит. */
    const waitForRetry = (ms) => new Promise((resolve) => {
      if (disposed) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        retryWaits.delete(finish);
        clearTimeout(timer);
        timers.delete(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, ms));
      timers.add(timer);
      retryWaits.add(finish);
    });

    // Самопроверка канала — после стартовой паузы, когда gateway уже смонтирован
    // (синхронная проба в apply давала ложный «не объявил»). Таймер снимается в
    // общем dispose-обработчике, поэтому после выгрузки проба не стреляет.
    channelProbe = setTimeout(() => {
      channelProbe = null;
      if (disposed) return;
      try {
        probeCardChannel(ctx);
      } catch (error) {
        log(ctx, "warn", `канал асайна: самопроверка упала: ${error?.message ?? error}`);
      }
    }, catchUpMs);

    diag({ watched: watchedBoards() });
    if (boards.length === 0 && roots.length === 0) {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      diag({ fatal: "в конфиге плагина нет boards и roots" });
      log(ctx, "info", "сторож доски выключен: в конфиге плагина нет boards и roots");
      return;
    }

    /** Повторный обход досок: нужен, когда роль появляется позже карточки. */
    const reannounce = [];

    /**
     * Отправить один наряд в сессию; `true` — принят.
     *
     * У каждой доставки свой `AbortController`: контроллер лежит в наборе
     * `controllers` и снимается по завершении, а по dispose все активные
     * отменяются — `sessionController.prompt` получает aborted-сигнал, и сессия
     * снимает сообщение из очереди. После dispose новые доставки не стартуют.
     */
    /**
     * Существует ли сессия: `true`/`false` или `null`, если проверить нельзя.
     * Нужно, чтобы снимать из pending наряды для удалённых/архивных сессий.
     */
    const sessionExists = async (sessionId) => {
      const query = ctx.get?.("sessionQuery");
      if (!query || typeof query.observeSession !== "function") return null;
      let lease;
      try {
        lease = await query.observeSession(sessionId, { projectionMode: "none" });
        return true;
      } catch (error) {
        const text = `${error?.code ?? ""} ${error?.message ?? error}`;
        if (/not.?found|NOT_FOUND/i.test(text)) return false;
        return null;
      } finally {
        try {
          lease?.[Symbol.dispose]?.call(lease);
        } catch {
          /* release не должен ломать проверку */
        }
      }
    };

    const deliver = async (item) => {
      if (disposed) return { ok: false, permanent: false, kind: "disposed" };
      const service = ctx.sessionController;
      if (!service || typeof service.prompt !== "function") {
        log(ctx, "warn", "нет сервиса sessionController — наряд не отправлен");
        return { ok: false, permanent: false };
      }
      const controller = new AbortController();
      controllers.add(controller);
      let timer;
      // Гонка с таймаутом, а не только abort: prompt может не реагировать на
      // signal, и тогда без race доставка зависала (issue #3).
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`dsh-kanban/delivery-timeout: ${deliverTimeoutMs} мс`));
        }, deliverTimeoutMs);
      });
      try {
        await Promise.race([
          service.prompt(
            {
              requestId: randomUUID(),
              sessionId: item.sessionId,
              mode: "queue",
              content: [{ type: "text", text: noticeText(item) }],
            },
            controller.signal,
          ),
          timeout,
        ]);
        if (disposed) return { ok: false, permanent: false, kind: "disposed" };
        log(ctx, "info", `наряд по #${item.cardId} (${item.kind}) → ${item.sessionId}`);
        return { ok: true, permanent: false, kind: "ok" };
      } catch (error) {
        if (controller.signal.aborted && !disposed) {
          // Не смерть плагина, а наш собственный таймаут: наряд в pending,
          // повтор после следующего старта/события (issue #3).
          diagEvent({ step: "deliver-timeout", card: item.cardId ?? null, session: item.sessionId ?? null, timeoutMs: deliverTimeoutMs });
          log(ctx, "warn", `наряд по #${item.cardId} не доставлен за ${deliverTimeoutMs} мс: ${item.sessionId}`);
          return { ok: false, permanent: false, kind: "timeout", error: `timeout ${deliverTimeoutMs} ms` };
        }
        if (controller.signal.aborted || disposed) {
          log(ctx, "info", `наряд по #${item.cardId} (${item.kind}) отменён: плагин выгружается`);
          return { ok: false, permanent: false, kind: "disposed", error: "disposed" };
        }
        // Ошибки делим по смыслу (#099): `agent-busy` — штатно занятая сессия
        // (не сбой, ждём и повторяем), `permanent` — получатель недоступен
        // навсегда (удалён, subagent-роутинг, залоченный пресет), `failed` —
        // прочая ошибка (повторяем с backoff, затем файловая очередь).
        const classified = classifyPromptError(error);
        diagEvent({
          step: classified.busy ? "prompt-busy" : "prompt-failed",
          permanent: classified.permanent,
          kind: classified.kind,
          card: item.cardId ?? null,
          session: item.sessionId ?? null,
          error: String(error?.stack ?? error?.message ?? error),
        });
        if (classified.busy) {
          log(ctx, "info", `сессия ${item.sessionId} занята (agent-busy) — наряд по #${item.cardId} повторим позже`);
        } else if (!classified.permanent) {
          log(ctx, "warn", `наряд по #${item.cardId} не доставлен (${item.sessionId}): ${error?.message ?? error}`);
        }
        return { ok: false, permanent: classified.permanent, busy: classified.busy, kind: classified.kind, error: String(error?.message ?? error) };
      } finally {
        clearTimeout(timer);
        controllers.delete(controller);
      }
    };

    for (const board of watchedBoards()) {
      const root = String(board);
      const tasksDir = mainTasksDir(root);
      const stateFile = path.join(root, ".kanban", ".watcher-state.json");
      // Минимум карточек в `todo` (`.kanban/board.json`): по нему решается, пора ли
      // будить оркестратора. Читаем на каждый обход — конфиг может поправить сам
      // оркестратор, а файл дешёвый.
      const boardFile = path.join(root, ".kanban", "board.json");
      let previous = readSnapshot(root);
      diagEvent({ board: root, step: "board-start", tasksDir, previous: previous === null ? null : previous.size });
      if (previous === null) {
        log(ctx, "warn", `нет каталога карточек: ${tasksDir}`);
        continue;
      }

      // Автокарту ролей читаем с доски: она переживает перезапуск профиля.
      // Ручной конфиг главнее — он остаётся на случай, когда событие не пришло.
      const boardRoles = rolesFor(root);
      for (const [role, sessionId] of Object.entries(loadState(path.join(String(board), ".kanban", ROLES_FILE)))) {
        if (!configuredRoles[role] && !boardRoles[role]) boardRoles[role] = String(sessionId);
      }

      // Состояние: версия + TTL + ключи (старый плоский формат читается как есть).
      let state = readWatcherState(stateFile, { ttlMs: stateTtl }).keys;
      const pendingFile = path.join(String(board), ".kanban", PENDING_FILE);
      // Файловая очередь нарядов (#099): fallback, когда prompt не прошёл.
      let pending = loadState(pendingFile);
      // Налярд мог дойти позже, уже после неудачной попытки: такой след не нужен.
      const deliveredKeys = Object.keys(pending).filter((key) => state[key]);
      if (deliveredKeys.length > 0) {
        pending = updateJsonObject(pendingFile, (current) => {
          for (const key of deliveredKeys) delete current[key];
          return current;
        });
      }
      // Ключи, наряды по которым уже в полёте: файл состояния пишется только после
      // успешной доставки, поэтому без этого набора два обхода (стартовый и по
      // появлению роли, или стартовый и повтор недоставленного) успевают запланировать
      // один и тот же наряд дважды.
      const inFlight = new Set();
      /** Снять наряд из файловой очереди (по свежему файлу, не по снимку в памяти). */
      const dropPending = (...keys) => {
        pending = updateJsonObject(pendingFile, (current) => {
          for (const key of keys) delete current[key];
          return current;
        });
        return pending;
      };
      /**
       * Положить недоставленный наряд в файловую очередь: причина, класс ошибки,
       * число попыток и время следующей. Видно в файле, doctor'е, диагностике и
       * на доске (строка предупреждений).
       */
      const rememberPending = (key, item, result = {}) => {
        const nowIso = new Date().toISOString();
        pending = updateJsonObject(pendingFile, (current) => {
          const previous = current[key] ?? {};
          current[key] = {
            cardId: item.cardId,
            status: item.status,
            kind: item.kind ?? previous.kind ?? "",
            sessionId: item.sessionId,
            text: item.text,
            // Рабочее дерево — часть текста наряда, поэтому едет вместе с ним.
            worktree: item.worktree ?? "",
            at: previous.at ?? nowIso,
            lastAttemptAt: nowIso,
            attempts: Number(previous.attempts ?? 0) + 1,
            lastError: result.error || previous.lastError || "",
            lastStatus: result.kind || previous.lastStatus || "failed",
            nextAttemptAt: result.nextAttemptAt || "",
          };
          return current;
        });
      };
      /** Наряд в очереди ещё актуален: карточка на месте, в том же статусе/версии. */
      const retryStillCurrent = (key, item) => {
        // Наряд о недоборе — про состояние доски, а не про карточку: его живёт
        // или снимает announceRefill, сверять тут нечего.
        if (!item.cardId) return true;
        try {
          const snapshot = readSnapshot(root);
          if (snapshot === null) return true;
          const card = snapshot.get(item.cardId);
          if (!card || card.status !== item.status) return false;
          if (item.kind === ASSIGNMENT_KIND) {
            return String(card.owner ?? "") === String(item.sessionId ?? "");
          }
          return key === deliveryKey(card, item.status);
        } catch {
          return true;
        }
      };
      const deliverOnce = (key, item, options = {}) => {
        if (disposed) return;
        if (state[key] || inFlight.has(key)) return;
        // Файловый тик не дёргает наряд раньше назначенного времени повтора.
        if (options.fromQueue) {
          const due = Date.parse(item?.nextAttemptAt ?? "");
          if (Number.isFinite(due) && due > Date.now()) return;
        }
        diagEvent({ board: root, step: "deliver-once", key, card: item.cardId ?? null, session: item.sessionId ?? null, queue: options.fromQueue === true });
        inFlight.add(key);
        void (async () => {
          await deliveryGate.acquire();
          try {
            if (disposed) return;
            // Граница доски: наряд уходит только сессии, чей каталог внутри этого корня.
            let cwd = null;
            let cwdFailed = false;
            try {
              cwd = await sessionCwdFromContext(ctx, item.sessionId, { timeoutMs: cwdTimeoutMs });
            } catch {
              // Таймаут/ошибка чтения cwd — не повод штурмовать сессию вслепую:
              // наряд остаётся в pending и повторится позже (issue #3).
              cwdFailed = true;
              cwd = null;
            }
            if (disposed) return;
            if (cwdFailed) {
              // Холодная/долго простаивавшая сессия может не отдать cwd за
              // отведённое время. Граница доски — страховка, а не условие
              // доставки: роль уже привязана к этой доске, поэтому шлём prompt
              // без проверки cwd (issue #5).
              diagEvent({ board: root, step: "cwd-timeout", card: item.cardId ?? null, session: item.sessionId ?? null, timeoutMs: cwdTimeoutMs, deliveredAnyway: true });
              log(ctx, "warn", `cwd сессии ${item.sessionId} не получен за ${cwdTimeoutMs} мс — наряд по #${item.cardId} отправляю без проверки границы доски`);
            } else {
              diagEvent({ board: root, step: "deliver-cwd", card: item.cardId ?? null, session: item.sessionId ?? null, cwd });
            }
            if (cwd !== null && boardRootOf(cwd) !== path.resolve(root)) {
              diagEvent({ board: root, step: "deliver-skipped-board", card: item.cardId ?? null, session: item.sessionId ?? null, cwd });
              log(ctx, "warn", `наряд по #${item.cardId} пропущен: сессия ${item.sessionId} вне доски ${root}`);
              return;
            }
            // Из файловой очереди повторяем только живой наряд: карточка могла
            // уехать дальше, пока наряд ждал в очереди.
            if (options.fromQueue && !retryStillCurrent(key, item)) {
              diagEvent({ board: root, step: "queue-stale", key, card: item.cardId ?? null, session: item.sessionId ?? null, status: item.status ?? null });
              boardEvent(root, { type: "deliver.stale", card: item.cardId, session: item.sessionId, status: item.status ?? "" });
              dropPending(key);
              return;
            }
            const maxAttempts = 1 + deliveryPolicy.retries;
            let attempt = 0;
            for (;;) {
              attempt += 1;
              const result = await deliver(item).catch((error) => ({
                ok: false,
                permanent: false,
                busy: false,
                kind: "failed",
                error: String(error?.message ?? error),
              }));
              // По dispose состояние на диске не трогаем: стартовый обход следующего
              // запуска объявит всё, что ещё ждёт роль, — потерять наряд нечего.
              if (disposed) return;
              // Выгрузка посреди цикла — не ошибка доставки, просто выходим.
              if (result.kind === "disposed") return;
              if (result.ok === true) {
                // Merge со свежим файлом: ключи, добавленные другим обходом, не теряются,
                // а снятый ключ не возвращается из устаревшего снимка в памяти.
                state = mergeWatcherState(stateFile, { add: { [key]: new Date().toISOString() } }, { ttlMs: stateTtl }).keys;
                // Доставка по доске — повод сверить её карту ролей (отчёт агрегируется).
                reportRoleMismatches(root);
                dropPending(key);
                diagEvent({ board: root, step: "delivered", key, attempts: attempt, fromQueue: options.fromQueue === true, card: item.cardId ?? null, session: item.sessionId ?? null });
                boardEvent(root, {
                  type: "deliver.delivered",
                  card: item.cardId,
                  session: item.sessionId,
                  kind: item.kind ?? "",
                  attempts: attempt,
                  fromQueue: options.fromQueue === true ? true : undefined,
                });
                refreshMetrics(root);
                return;
              }
              if (result.permanent === true) {
                // Получатель недоступен навсегда: не копим очередь, но и не молчим.
                diagEvent({ board: root, step: "deliver-permanent-failed", key, kind: result.kind ?? null, card: item.cardId ?? null, session: item.sessionId ?? null, error: result.error ?? "" });
                log(ctx, "warn", `наряд по #${item.cardId} снят: ${deliveryReason(result.kind, result.error ?? "получатель недоступен")}`);
                dropPending(key);
                boardEvent(root, {
                  type: "deliver.permanent_failed",
                  card: item.cardId,
                  session: item.sessionId,
                  kind: result.kind ?? "",
                  error: result.error ?? "",
                });
                return;
              }
              // agent-busy и временные ошибки: наряд — в файловую очередь с причиной
              // и временем следующей попытки; очередь видна пользователю.
              const delayMs = retryDelayMs(attempt, deliveryPolicy);
              const nextAttemptAt = nextAttemptIso(delayMs);
              rememberPending(key, item, { error: result.error ?? "", kind: result.kind ?? "failed", nextAttemptAt });
              boardEvent(root, {
                type: result.busy === true ? "deliver.busy" : "deliver.failed",
                card: item.cardId,
                session: item.sessionId,
                kind: result.kind ?? "failed",
                attempt,
                error: result.error ?? "",
              });
              diagEvent({
                board: root,
                step: "deliver-failed",
                permanent: false,
                kind: result.kind ?? "failed",
                busy: result.busy === true,
                attempt,
                key,
                card: item.cardId ?? null,
                session: item.sessionId ?? null,
                error: result.error ?? "",
              });
              if (attempt >= maxAttempts) {
                // Ретраи внутри доставки исчерпаны — наряд остаётся в файловой
                // очереди до следующего тика/старта. Это не потеря и не эскалация.
                diagEvent({ board: root, step: "delivery-queued", key, kind: result.kind ?? "failed", busy: result.busy === true, attempts: attempt, nextInMs: delayMs, nextAttemptAt, card: item.cardId ?? null, session: item.sessionId ?? null });
                log(ctx, "warn", `наряд по #${item.cardId} в файловой очереди (${deliveryReason(result.kind, result.error ?? "ошибка")}), попыток ${attempt}, повтор через ${Math.round(delayMs / 1000)} с`);
                boardEvent(root, {
                  type: "deliver.queued",
                  card: item.cardId,
                  session: item.sessionId,
                  kind: result.kind ?? "failed",
                  attempts: attempt,
                  nextAttemptAt,
                });
                return;
              }
              diagEvent({ board: root, step: "deliver-retry", key, kind: result.kind ?? "failed", busy: result.busy === true, attempt, nextInMs: delayMs, nextAttemptAt, card: item.cardId ?? null, session: item.sessionId ?? null });
              await waitForRetry(delayMs);
              if (disposed) return;
              if (!retryStillCurrent(key, item)) {
                diagEvent({ board: root, step: "deliver-retry-stale", key, card: item.cardId ?? null, session: item.sessionId ?? null });
                boardEvent(root, { type: "deliver.stale", card: item.cardId, session: item.sessionId, kind: item.kind ?? "" });
                dropPending(key);
                return;
              }
            }
          } finally {
            inFlight.delete(key);
            deliveryGate.release();
          }
        })();
      };

      // Файловая очередь: тик повторяет наряды, чей nextAttemptAt наступил.
      // Один тик на плагин (ниже), здесь — функция для конкретной доски.
      const retryPendingQueue = () => {
        if (disposed) return;
        let current;
        try {
          current = loadState(pendingFile);
        } catch {
          return;
        }
        let due = 0;
        for (const [key, item] of Object.entries(current)) {
          if (!item || typeof item !== "object") continue;
          if (!isSessionId(item.sessionId)) continue;
          const at = Date.parse(item.nextAttemptAt ?? "");
          if (Number.isFinite(at) && at > Date.now()) continue;
          due += 1;
          deliverOnce(key, item, { fromQueue: true });
        }
        if (due > 0) diagEvent({ board: root, step: "queue-tick", due, pending: Object.keys(current).length });
      };
      retryBoards.push(retryPendingQueue);

      /**
       * Сигнал о недоборе `todo`: один наряд на недобор, а не на каждый тик доски.
       *
       * Недобор — состояние доски, поэтому снимаем сигнал (ключ в файле состояния)
       * ровно тогда, когда `todo` добрал до минимума: следующий недобор снова
       * разбудит оркестратора.
       */
      const announceRefill = (next) => {
        if (disposed) return;
        let plan;
        try {
          plan = planRefillNotice(next, { minTodo: readMinTodo(boardFile), dispatcher: boardRoles.dispatcher, board: root });
        } catch (error) {
          log(ctx, "warn", `не разобрал пополнение todo: ${error?.message ?? error}`);
          return;
        }
        if (plan.short) {
          if (plan.notice) deliverOnce(REFILL_KEY, plan.notice);
          return;
        }
        if (state[REFILL_KEY]) {
          // Снимаем ключ ровно у свежего файла: запись состояния из этого же
          // обхода не должна вернуть только что удалённый сигнал.
          state = mergeWatcherState(stateFile, { remove: [REFILL_KEY] }, { ttlMs: stateTtl }).keys;
        }
        if (pending[REFILL_KEY]) {
          // Недоставленный сигнал того же недобора: недобора больше нет — повторять
          // нечего.
          dropPending(REFILL_KEY);
        }
      };

      const announce = (before, next) => {
        if (disposed) return;
        let notices = [];
        try {
          notices = planNotices(before, next, { ...boardRoles, board: root });
        } catch (error) {
          diagEvent({ board: root, step: "plan-transitions-failed", error: String(error?.message ?? error) });
          log(ctx, "warn", `не разобрал переходы доски: ${error?.message ?? error}`);
          return;
        }
        // Асайн из `backlog` (`todo` с владельцем) ядро не объявляет — это не переход
        // статуса, а выдача задачи конкретному исполнителю.
        try {
          notices = notices.concat(planAssignmentNotices(before, next, { board: root }));
        } catch (error) {
          diagEvent({ board: root, step: "plan-assignments-failed", error: String(error?.message ?? error) });
          log(ctx, "warn", `не разобрал асайны доски: ${error?.message ?? error}`);
        }
        diagEvent({
          board: root,
          step: "announce",
          before: before.size,
          next: next.size,
          notices: notices.map((item) => ({ key: item.key ?? null, kind: item.kind ?? null, card: item.cardId ?? null, session: item.sessionId ?? null })),
        });
        for (const item of notices) {
          // Владелец обязан быть id сессии: человекочитаемая метка в `owner`
          // (старый формат) иначе уходит в prompt и навсегда оседает в pending.
          if (!isSessionId(item.sessionId)) {
            diagEvent({ board: root, step: "notice-invalid-owner", kind: item.kind ?? null, card: item.cardId ?? null, session: item.sessionId ?? null });
            log(ctx, "warn", `наряд по #${item.cardId} пропущен: владелец «${item.sessionId ?? ""}» не похож на id сессии`);
            continue;
          }
          // У асайна свой ключ: он учитывает владельца, иначе перепривязка в `todo`
          // осталась бы без наряда.
          const key = item.key ?? deliveryKey(next.get(item.cardId), item.status);
          // Рабочее дерево карточки едет в тексте наряда: открытая задача живёт там,
          // и роли надо работать из этого каталога, а не из основного чекаута.
          const worktree = next.get(item.cardId)?.worktree ?? "";
          deliverOnce(key, worktree ? { ...item, worktree } : item);
        }
        announceRefill(next);
      };

      // 1. Что уже ждёт роль: карточка могла зависнуть в in-review/testing/ready
      //    до запуска сторожа. Повторов не будет — их гасит файл состояния.
      const startPass = setTimeout(async () => {
        timers.delete(startPass);
        diagEvent({ board: root, step: "start-pass", pending: Object.keys(pending).length });
        if (disposed) return;
        // Ссылки на удалённые/архивные сессии не должны вечно жить в pending:
        // наряд для них повторить невозможно, а файл из-за них растёт.
        for (const [key, item] of Object.entries(pending)) {
          if (disposed) return;
          if (pending[key] !== item) continue;
          const exists = await sessionExists(item.sessionId);
          if (exists === false) {
            dropPending(key);
            diagEvent({ board: root, step: "pending-dropped-dead-session", key, session: item.sessionId });
            log(ctx, "warn", `pending по #${item.cardId} снят: сессия ${item.sessionId} больше не существует`);
          }
        }
        if (disposed) return;
        try {
          announce(new Map(), previous);
        } catch (error) {
          log(ctx, "warn", `не разобрал стартовое состояние доски: ${error?.message ?? error}`);
        }
        refreshMetrics(root);
        // Прошлый запуск не смог доставить наряд — пробуем снова. Идём через тот
        // же deliverOnce: если объявление выше уже взяло наряд в работу, повтор
        // не отправит второе сообщение.
        for (const [key, item] of Object.entries(pending)) {
          if (!isSessionId(item.sessionId)) {
            diagEvent({ board: root, step: "pending-dropped-invalid-owner", key, session: item.sessionId ?? null });
            log(ctx, "warn", `pending по #${item.cardId} снят: владелец «${item.sessionId ?? ""}» не id сессии`);
            dropPending(key);
            continue;
          }
          const card = previous.get(item.cardId);
          // След мог устареть: карточка уехала дальше или её уже нет на доске.
          // Такой наряд отправлять нечего — молча снимаем, иначе он висел бы в
          // файле и повторялся при каждом старте.
          if (!card || card.status !== item.status) {
            dropPending(key);
            continue;
          }
          deliverOnce(key, item);
        }
      }, catchUpMs);
      timers.add(startPass);

      // Тот же обход с пустым «предыдущим»: зовём, когда роль появилась позже
      // карточки, которая её ждёт. Повторов не будет — доставленные наряды лежат
      // в файле состояния по ключу id:status:updated.
      reannounce.push(() => {
        if (disposed) return;
        announce(new Map(), previous);
      });

      // 2. Переходы: следим за каталогами карточек и разбираем изменения.
      //    Кроме основной доски — доски рабочих деревьев и сами `worktrees/`:
      //    по ним видно появление и уборку дерева. Набор каталогов меняется,
      //    поэтому наблюдения сверяем на каждом тике.
      let timer = null;
      const watched = new Map();
      const tick = () => {
        timer = null;
        if (disposed) return;
        const next = readSnapshot(root);
        diagEvent({ board: root, step: "tick", next: next === null ? null : next.size });
        if (next === null) return;
        const before = previous;
        previous = next;
        announce(before, next);
        refreshMetrics(root);
        syncWatch();
      };
      const onEvent = () => {
        if (disposed) return;
        // На доску — один актуальный таймер паузы: старый снимаем и убираем из
        // набора, иначе таймеры копились бы без предела и держали процесс.
        if (timer !== null) {
          clearTimeout(timer);
          timers.delete(timer);
          timer = null;
        }
        const handle = setTimeout(() => {
          timers.delete(handle);
          timer = null;
          tick();
        }, debounceMs);
        timer = handle;
        timers.add(handle);
      };
      const syncWatch = () => {
        if (disposed) return;
        const dirs = watchDirs(root);
        for (const [dir, watcher] of watched) {
          if (dirs.has(dir)) continue;
          // Дерево убрали — наблюдение за ним закрываем, иначе оно держит дескриптор.
          try {
            watcher.close();
          } catch {
            /* уже закрыт */
          }
          watched.delete(dir);
        }
        for (const dir of dirs) {
          if (watched.has(dir)) continue;
          try {
            const watcher = fs.watch(dir, onEvent);
            watched.set(dir, watcher);
            watchers.push(watcher);
            diagEvent({ board: root, step: "watch-ok", dir });
          } catch (error) {
            diagEvent({ board: root, step: "watch-failed", dir, error: String(error?.message ?? error) });
            log(ctx, "warn", `не слежу за ${dir}: ${error?.message ?? error}`);
          }
        }
      };
      syncWatch();
    }

    // Файловая очередь нарядов (#099): периодический тик по всем доскам. Наряд,
    // оставшийся в pending после ретраев (agent-busy/временная ошибка),
    // повторяется, когда наступит его nextAttemptAt, — без перезапуска профиля.
    if (retryBoards.length > 0 && !disposed) {
      const queueTimer = setInterval(() => {
        if (disposed) return;
        for (const retry of retryBoards) {
          try {
            retry();
          } catch (error) {
            diagEvent({ step: "queue-tick-failed", error: String(error?.message ?? error) });
          }
        }
      }, deliveryPolicy.retryTickMs);
      timers.add(queueTimer);
    }

    // Внешний API по loopback (ТЗ §5.7, #101): файлы `.events`/`.metrics.json`
    // обязательны, HTTP — опционален и по умолчанию выключен. Включается
    // `api: { enabled: true, port }` в строке плагина; слушает только 127.0.0.1,
    // без внешней auth.
    if (config?.api?.enabled === true && !disposed) {
      try {
        const api = createApiServer({
          boards: () => watchedBoards(),
          log: (level, message) => log(ctx, level, message),
        });
        const port = Number.isFinite(Number(config?.api?.port)) ? Number(config.api.port) : 8787;
        apiRegistration = api;
        void api
          .listen(port, "127.0.0.1")
          .then((address) => {
            if (disposed) {
              void api.close();
              return;
            }
            diagEvent({ step: "api-start", port: address.port, host: address.address, boards: watchedBoards().length });
            log(ctx, "info", `API доски слушает http://127.0.0.1:${address.port}`);
          })
          .catch((error) => {
            diagEvent({ step: "api-failed", error: String(error?.message ?? error) });
            log(ctx, "warn", `API доски не поднялся: ${error?.message ?? error}`);
            apiRegistration = null;
          });
      } catch (error) {
        diagEvent({ step: "api-failed", error: String(error?.message ?? error) });
        log(ctx, "warn", `API доски не создан: ${error?.message ?? error}`);
      }
    }

    // Роль сессии узнаём сами: DSH объявляет выбор пресета глобальным событием
    // `agent-preset/selected` (sessionId, agentPreset) — см. dsh-agent-presets.
    // Так id ролей не приходится держать руками, и они не стареют, когда сессию
    // роли пересоздают: новая сессия снова выберет пресет и снова объявится.
    const persistRoles = (root) => {
      if (root === undefined || root === null || root === "") return;
      const auto = {};
      const boardRoles = rolesFor(root);
      for (const role of ROLES) {
        if (!configuredRoles[role] && boardRoles[role]) auto[role] = boardRoles[role];
      }
      saveState(path.join(String(root), ".kanban", ROLES_FILE), auto);
    };
    ctx.on?.("agent-preset/selected", (sessionId, agentPreset) => {
      if (disposed) return;
      const role = roleOfPreset(agentPreset);
      if (!role || configuredRoles[role]) return;
      const id = String(sessionId ?? "");
      if (!id) return;
      // Доска по умолчанию: единственная наблюдаемая (тесты и профиль с одним
      // проектом). Иначе роль до прихода cwd остаётся без подтверждения.
      const all = watchedBoards();
      const fallbackRoot = all.length === 1 ? all[0] : null;
      const fallbackKey = fallbackRoot ?? "";
      const fallbackRoles = rolesFor(fallbackKey);
      if (fallbackRoles[role] === id) return;
      // Закрепляем сразу: карту ролей надо успеть записать до перезапуска профиля.
      fallbackRoles[role] = id;
      persistRoles(fallbackKey);
      reportRoleMismatches(fallbackKey);
      log(ctx, "info", `роль ${role} закреплена за сессией ${id} (пресет ${agentPreset})`);
      // Сессия вне наблюдаемых досок ролью быть не может: пресет, выбранный в чужом
      // воркспейсе, иначе перехватит роль и наряды уйдут не туда. Проверка
      // асинхронная (нужен cwd сессии), поэтому роль переносится или снимается после ответа.
      void (async () => {
        let cwd = null;
        try {
          cwd = await sessionCwdFromContext(ctx, id);
        } catch {
          cwd = null;
        }
        if (disposed) return;
        if (cwd === null) return;
        const root = boardRootOf(cwd);
        if (root === null) {
          if (fallbackRoles[role] === id) {
            delete fallbackRoles[role];
            persistRoles(fallbackKey);
            log(ctx, "warn", `сессия ${id} вне досок сторожа — роль ${role} снята`);
          }
          return;
        }
        // Роль принадлежит той доске, внутри которой живёт сессия.
        if (String(root) !== String(fallbackKey)) {
          if (fallbackRoles[role] === id) delete fallbackRoles[role];
          rolesFor(root)[role] = id;
          persistRoles(root);
          if (fallbackKey !== "") persistRoles(fallbackKey);
          log(ctx, "info", `роль ${role} закреплена за доской ${root} (сессия ${id})`);
        }
      })();
      // Карточки, которые ждали роль до её появления, иначе остались бы без наряда
      // до следующего перехода: сессия роли выбирает пресет один раз при создании.
      for (const again of reannounce) {
        try {
          again();
        } catch (error) {
          log(ctx, "warn", `не объявил доску после появления роли: ${error?.message ?? error}`);
        }
      }
    });

    // Синхронизация с kanban-hub (M1, #072): локальные файлы ↔ общий хаб.
    if (syncSettings(config).enabled && !disposed) {
      const syncCfg = syncSettings(config);
      const firstBoard = boards.find((entry) => entry !== null && entry !== undefined);
      const syncBoard = syncCfg.board ?? (firstBoard ? path.resolve(String(firstBoard && typeof firstBoard === "object" ? firstBoard.path : firstBoard)) : null);
      if (syncBoard) {
        const runSync = () => {
          if (disposed) return;
          void syncOnce({
            board: syncBoard,
            settings: syncCfg,
            log: (level, message) => log(ctx, level, message),
          })
            .then((summary) => {
              if (summary.pushed > 0 || summary.conflicts > 0 || summary.errors > 0) {
                diagEvent({ step: "sync-run", board: syncBoard, ...summary });
              }
            })
            .catch((error) => {
              diagEvent({ step: "sync-failed", board: syncBoard, error: String(error?.message ?? error) });
            });
        };
        timers.add(setTimeout(runSync, 5000));
        timers.add(setInterval(runSync, syncCfg.intervalMs));
      } else {
        log(ctx, "warn", "sync включён, но не задан board (ни в sync.board, ни в boards)");
      }
    }

    // Холодный старт = молодой Host-процесс. HMR-перезагрузка модуля
    // пересоздаёт diagState (applyCount снова 1), но процесс живёт давно.
    const coldStart = (process.uptime?.() ?? 0) < 120;

    // Автостарт рабочего дня: .kanban/autostart.json, только на холодном старте.
    if (coldStart && !disposed) {
      void runAutostart(ctx, {
        boards: watchedBoards(),
        home: process.env.DSH_HOME,
        diagEvent,
        log: (level, message) => log(ctx, level, message),
        disposed: () => disposed,
      }).catch((error) => {
        diagEvent({ step: "autostart-failed", error: String(error?.message ?? error) });
      });
    }

    // Stale-watchdog (issue #4): карточка стоит, роль не двигает — напоминание/эскалация.
    if (staleSettings(config).enabled && !disposed) {
      const runStale = () => {
        if (disposed) return;
        void runStaleWatchdog(ctx, {
          boards: watchedBoards(),
          config,
          deliver,
          diagEvent,
          log: (level, message) => log(ctx, level, message),
          disposed: () => disposed,
        }).catch((error) => {
          diagEvent({ step: "stale-scan-failed", error: String(error?.message ?? error) });
          log(ctx, "warn", `stale-watchdog не сработал: ${error?.message ?? error}`);
        });
      };
      timers.add(setTimeout(runStale, 5000));
      timers.add(setInterval(runStale, 10 * 60 * 1000));
    }

    // Авто-возврат прерванных сессий (issue #4): не блокирует apply, ошибки — в diag.
    if (resumeSettings(config).enabled && !disposed && coldStart) {
      void resumeInterruptedSessions(ctx, {
        boards: watchedBoards(),
        config,
        disposed: () => disposed,
        log: (level, message) => log(ctx, level, message),
        diagEvent,
      }).catch((error) => {
        diagEvent({ step: "resume-scan-failed", error: String(error?.message ?? error) });
        log(ctx, "warn", `авто-возврат сессий не сработал: ${error?.message ?? error}`);
      });
    }

    // Сверка карт ролей с пресетами — отложенно после старта: apply не должен
    // читать логи сессий (в большом проекте это десятки досок и сотни мегабайт).
    auditRoleMaps(watchedBoards());

    applyRecord.boards = watchedBoards().length;
    applyRecord.watchers = watchers.length;
    diag({ applied: { at: new Date().toISOString(), watchers: watchers.length, boards: watchedBoards().length }, host: hostTaskSnapshot(ctx) });
    log(ctx, "info", `сторож доски: каталогов ${watchers.length}, ролей ${[...rolesByRoot.values()].reduce((n, item) => n + Object.keys(item).length, 0)}`);
  } catch (error) {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    applyRecord.error = String(error?.stack ?? error?.message ?? error);
    diag({ fatal: applyRecord.error });
    log(ctx, "warn", `сторож доски не запустился: ${error?.message ?? error}`);
  }
}
