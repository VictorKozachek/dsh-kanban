/**
 * Внешний read-only API доски по loopback-HTTP (ТЗ §5.7, карточка #101).
 *
 * Транспорт опционален: файлы `.kanban/.events/*.jsonl` и `.kanban/.metrics.json`
 * обязательны и живут без сервера. HTTP — только loopback (`127.0.0.1`), без
 * внешней auth, и по умолчанию выключен (включается `api: { enabled: true, port }`
 * в строке плагина).
 *
 * Endpoints:
 *   GET  /health                     — жив ли сервер, какие доски
 *   GET  /metrics?board=DIR          — метрики (только чтение: файл не пишется)
 *   GET  /cards?board=DIR            — карточки (слитый снимок с деревьями)
 *   GET  /events?board=DIR&limit=N   — журнал событий (type/card/since — фильтры)
 *   GET  /validate?board=DIR         — валидация: статусы, дубли, tracker
 *   POST /validate                   — то же, тело `{ board }`
 *   POST /move   { board, id, status, owner?, role?, note?, tokens?, branch?,
 *                  worktree?, force?, noCommit?, noBoard?, requestId }
 *   POST /commit { board, id, message?, branch?, noMerge?, reason?, dryRun?,
 *                  requestId }
 *
 * POST /move и POST /commit идемпотентны по `requestId` (в теле или заголовке
 * `Idempotency-Key`): повтор с тем же id не запускает скрипт второй раз и
 * возвращает сохранённый ответ. Идемпотентность переживает перезапуск —
 * `.kanban/.api-requests.json` (служебный, последние 200 запросов/сутки).
 *
 * GET-запросы доску не меняют: ни карточек, ни метрик, ни журнала.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";

import { appendEvent, readEvents } from "./events.js";
import { computeMetrics, metricsIssues } from "./metrics.js";
import { readBoardCards } from "./board-cards.js";
import { findDuplicateCards } from "./board-ignore.js";
import { trackerIssues } from "./tracker.js";
import { updateJsonObject } from "./watcher-state.js";

/** Файл идемпотентных запросов (служебный, в git не едет). */
export const API_REQUESTS_FILE = ".api-requests.json";

/** Сколько живёт запись идемпотентности. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** Сколько записей держим. */
export const IDEMPOTENCY_MAX = 200;

/** Сколько живёт пометка «requestId выполняется» (после сбоя процесса). */
export const PENDING_TTL_MS = 10 * 60 * 1000;

/** Предел тела запроса (защита от случайного мусора). */
export const BODY_LIMIT = 256 * 1024;

const SCRIPT_TIMEOUT_MS = 30_000;

/** Ответ скрипта → HTTP-ответ: коды task-move/task-commit → 4xx/5xx. */
export function scriptResponse(result, kind = "script") {
  const code = result?.code;
  const stdout = String(result?.stdout ?? "");
  const stderr = String(result?.stderr ?? "");
  if (code === 0) {
    return { status: 200, body: { ok: true, kind, code: 0, stdout, stderr } };
  }
  if (result?.missing === true || code === "missing") {
    return { status: 500, body: { ok: false, kind, error: "script_missing", message: "скрипт доски не найден" } };
  }
  const status = code === 2 ? 400 : code === 3 ? 409 : code === 1 ? 422 : 500;
  const error = code === 2 ? "bad_request" : code === 3 ? "conflict" : code === 1 ? "script_failed" : "script_error";
  return { status, body: { ok: false, kind, code, error, stdout, stderr, message: (stderr || stdout).trim().split("\n")[0] ?? "" } };
}

/** Запуск скрипта доски без шелла (как канал асайна): cwd — корень доски. */
export function runBoardScript(root, scriptName, args = [], options = {}) {
  const script = path.join(String(root), "bin", `${scriptName}.sh`);
  return new Promise((resolve) => {
    execFile(
      script,
      args.map(String),
      {
        cwd: String(root),
        timeout: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : SCRIPT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "");
        const err = String(stderr ?? "");
        if (!error) {
          resolve({ ok: true, code: 0, stdout: out, stderr: err });
          return;
        }
        if (error.code === "ENOENT") {
          resolve({ ok: false, code: "missing", missing: true, stdout: out, stderr: err });
          return;
        }
        resolve({ ok: false, code: Number.isInteger(error.code) ? error.code : 1, stdout: out, stderr: err });
      },
    );
  });
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Оставить только свежие записи (результаты — сутки, пометки «выполняется» — PENDING_TTL). */
function pruneRequests(current) {
  const entries = Object.entries(current)
    .filter(([, value]) => value && typeof value === "object")
    .sort((left, right) => Number(right[1].ts ?? 0) - Number(left[1].ts ?? 0));
  const kept = entries
    .filter(([, value]) => {
      const age = Date.now() - Number(value.ts ?? 0);
      return age <= (value.pending === true ? PENDING_TTL_MS : IDEMPOTENCY_TTL_MS);
    })
    .slice(0, IDEMPOTENCY_MAX);
  const next = {};
  for (const [key, value] of kept) next[key] = value;
  return next;
}

/**
 * Идемпотентность запроса: найти сохранённый ОТВЕТ по requestId.
 * Пометка «выполняется» (pending) ответом не считается — её отдельно ловит
 * `idempotentPending`; так параллельный дубль не примет чужой запуск за ответ.
 */
export function idempotentResult(root, requestId) {
  if (!requestId) return null;
  const store = readJson(path.join(String(root), ".kanban", API_REQUESTS_FILE));
  const entry = store?.[requestId];
  if (!entry || typeof entry !== "object" || entry.pending === true) return null;
  if (Date.now() - Number(entry.ts ?? 0) > IDEMPOTENCY_TTL_MS) return null;
  if (!Number.isFinite(Number(entry.status))) return null;
  return { status: Number(entry.status), body: entry.body ?? {}, headers: { "Idempotency-Replayed": "1" } };
}

/** Запрос с этим requestId уже выполняется (помечен до запуска скрипта). */
export function idempotentPending(root, requestId) {
  if (!requestId) return false;
  const store = readJson(path.join(String(root), ".kanban", API_REQUESTS_FILE));
  const entry = store?.[requestId];
  if (!entry || typeof entry !== "object" || entry.pending !== true) return false;
  return Date.now() - Number(entry.ts ?? 0) <= PENDING_TTL_MS;
}

/**
 * Пометить requestId как выполняющийся ДО запуска скрипта: параллельный дубль
 * (в этом процессе — через in-flight карту, в другом/после сбоя — через файл)
 * не запустит скрипт второй раз.
 */
export function markIdempotentPending(root, requestId, method = "") {
  if (!requestId) return;
  const file = path.join(String(root), ".kanban", API_REQUESTS_FILE);
  updateJsonObject(file, (current) => {
    current[requestId] = { ts: Date.now(), method, pending: true };
    return pruneRequests(current);
  });
}

/** Запомнить ответ для requestId (со старыми записями обращаемся как с файлом-картой). */
export function rememberIdempotent(root, requestId, status, body, method = "") {
  if (!requestId) return;
  const file = path.join(String(root), ".kanban", API_REQUESTS_FILE);
  updateJsonObject(file, (current) => {
    current[requestId] = { ts: Date.now(), method, status, body };
    return pruneRequests(current);
  });
}

/** Валидация доски: неизвестные статусы, дубли, трекерные расхождения. */
export function validateBoard(root) {
  const cards = readBoardCards(root);
  if (cards === null) {
    return { ok: false, problems: [{ code: "no_board", message: `нет каталога карточек: ${path.join(String(root), ".kanban", "tasks")}` }], warnings: [] };
  }
  const problems = [];
  const warnings = [];
  for (const card of cards) {
    if (card.statusError) {
      problems.push({ code: card.statusError.code ?? "unknown_status", card: card.id, message: card.statusError.message ?? `неизвестный статус «${card.rawStatus}»` });
    }
    if (card.statusWarning) warnings.push({ code: "legacy_status_alias", card: card.id, message: card.statusWarning });
  }
  const duplicates = findDuplicateCards(root);
  for (const item of duplicates.duplicates ?? []) {
    problems.push({ code: "duplicate_card", card: item.id, message: `#${item.id} продублирован: ${item.files.join(", ")}` });
  }
  for (const issue of trackerIssues(cards).issues) {
    warnings.push({ code: issue.kind, card: issue.card, message: issue.message });
  }
  return { ok: problems.length === 0, problems, warnings };
}

/**
 * Создать HTTP-сервер API (не слушает, пока не позовут `listen`).
 *
 * @param options - `{ boards, version, runScript, log }`: `boards` — массив или
 *   функция корней наблюдаемых досок; `runScript` — подмена запуска скриптов
 *   (тесты); `log` — `(level, message) => {}`.
 */
export function createApiServer(options = {}) {
  const boardsOf = () => {
    const value = typeof options.boards === "function" ? options.boards() : options.boards;
    return [...new Set((value ?? []).map((entry) => path.resolve(String(entry))))];
  };
  const runScript = typeof options.runScript === "function" ? options.runScript : runBoardScript;
  const log = typeof options.log === "function" ? options.log : () => {};
  const version = String(options.version ?? "");
  /** Выполняющиеся сейчас запросы: `доска\0requestId` → Promise их ответа. */
  const inflight = new Map();

  const resolveBoard = (requested) => {
    const boards = boardsOf();
    if (requested === undefined || requested === null || String(requested).trim() === "") {
      return { board: boards[0] ?? null, boards };
    }
    const wanted = path.resolve(String(requested));
    const board = boards.find((entry) => entry === wanted) ?? null;
    return { board, boards };
  };

  const json = (res, status, body, headers = {}) => {
    const text = `${JSON.stringify(body)}\n`;
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text),
      "cache-control": "no-store",
      ...headers,
    });
    res.end(text);
  };

  /**
   * Прочитать тело запроса. Большое тело НЕ рвёт сокет: остаток дренируется
   * (не копится в памяти), а обработчик отвечает 413 с `Connection: close` —
   * иначе клиент получал ECONNRESET вместо ответа.
   *
   * @returns `{ ok: true, text }` либо `{ ok: false, reason: "too_large" | "aborted" }`.
   */
  const readBody = (req) =>
    new Promise((resolve) => {
      let size = 0;
      let tooLarge = false;
      let settled = false;
      const chunks = [];
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      req.on("data", (chunk) => {
        if (tooLarge) return; // дренируем в /dev/null, не копим
        size += chunk.length;
        if (size > BODY_LIMIT) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => finish(tooLarge ? { ok: false, reason: "too_large" } : { ok: true, text: Buffer.concat(chunks).toString("utf8") }));
      req.on("error", () => finish({ ok: false, reason: "aborted" }));
      req.on("aborted", () => finish({ ok: false, reason: "aborted" }));
    });

  const handler = async (req, res) => {
    // Loopback-only: даже если сервер по ошибке слушает не тот адрес, чужой
    // запрос не обслуживаем (внешней auth нет — только граница интерфейса).
    const remote = String(req.socket?.remoteAddress ?? "");
    if (remote !== "" && !/^(127\.|::1$|::ffff:127\.)/.test(remote)) {
      json(res, 403, { ok: false, error: "forbidden", message: "API доступен только с loopback" });
      return;
    }
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch {
      json(res, 400, { ok: false, error: "bad_request" });
      return;
    }
    const method = String(req.method ?? "GET").toUpperCase();
    const route = url.pathname.replace(/\/+$/, "") || "/";
    const query = url.searchParams;
    const readOnly = method === "GET" || method === "HEAD";

    if (route === "/health") {
      if (!readOnly) return json(res, 405, { ok: false, error: "method_not_allowed" });
      const boards = boardsOf();
      return json(res, 200, { ok: true, name: "dsh-kanban", version, boards, now: new Date().toISOString() });
    }

    if (route === "/metrics" || route === "/cards" || route === "/events" || route === "/validate") {
      // POST допустим только для /validate; остальные читающие пути — только GET/HEAD.
      if (!readOnly && !(route === "/validate" && method === "POST")) {
        return json(res, 405, { ok: false, error: "method_not_allowed" });
      }
      let body = {};
      if (!readOnly) {
        const read = await readBody(req);
        if (!read.ok) {
          if (read.reason !== "too_large") return; // клиент оборвал — отвечать некому
          return json(res, 413, { ok: false, error: "too_large", message: "тело запроса больше предела" }, { connection: "close" });
        }
        try {
          body = read.text.trim() === "" ? {} : JSON.parse(read.text);
        } catch {
          return json(res, 400, { ok: false, error: "bad_request", message: "тело — не JSON" });
        }
      }
      const { board, boards } = resolveBoard(body?.board ?? query.get("board") ?? undefined);
      if (!board) {
        return json(res, 404, { ok: false, error: "unknown_board", message: "доска не найдена", boards });
      }
      if (route === "/metrics") {
        // GET /metrics ничего не пишет: метрики считаются на месте.
        const metrics = computeMetrics({ root: board });
        return json(res, 200, { ok: true, ...metrics, issues: metricsIssues(metrics) });
      }
      if (route === "/cards") {
        const cards = readBoardCards(board) ?? [];
        return json(res, 200, {
          ok: true,
          board,
          cards: cards.map((card) => ({
            id: card.id,
            title: card.title ?? "",
            status: card.status ?? "",
            owner: card.owner ?? "",
            role: card.role ?? "",
            spec: card.spec ?? "",
            tracker: card.tracker ?? "",
            since: card.since ?? "",
            updated: card.updated ?? "",
            worktree: card.worktree ?? "",
            source: card.source === "worktree" ? "worktree" : "board",
            unknownStatus: card.unknownStatus ?? "",
          })),
        });
      }
      if (route === "/events") {
        const limit = Math.min(1000, Math.max(1, Math.floor(Number(query.get("limit") ?? 200)) || 200));
        const events = readEvents(board, {
          limit,
          type: query.get("type") ?? "",
          card: query.get("card") ?? "",
          since: query.get("since") ?? "",
        });
        return json(res, 200, { ok: true, board, events });
      }
      const report = validateBoard(board);
      return json(res, 200, { ok: true, board, ...report });
    }

    if (route === "/move" || route === "/commit") {
      if (method !== "POST") return json(res, 405, { ok: false, error: "method_not_allowed" });
      const read = await readBody(req);
      if (!read.ok) {
        if (read.reason !== "too_large") return; // клиент оборвал — отвечать некому
        return json(res, 413, { ok: false, error: "too_large", message: "тело запроса больше предела" }, { connection: "close" });
      }
      let body;
      try {
        body = read.text.trim() === "" ? {} : JSON.parse(read.text);
      } catch {
        return json(res, 400, { ok: false, error: "bad_request", message: "тело — не JSON" });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { ok: false, error: "bad_request", message: "ожидается json-объект" });
      }
      const { board, boards } = resolveBoard(body.board);
      if (!board) return json(res, 404, { ok: false, error: "unknown_board", message: "доска не найдена", boards });
      const requestId = String(body.requestId ?? req.headers["idempotency-key"] ?? req.headers["x-request-id"] ?? "").trim();
      if (requestId === "") {
        return json(res, 400, { ok: false, error: "requestId_required", message: "нужен requestId (тело или заголовок Idempotency-Key)" });
      }
      const flightKey = `${board}\u0000${requestId}`;
      // Параллельный дубль, пока первый ещё выполняет скрипт: ждём его ответ и
      // отдаём тот же результат (скрипт не запускается второй раз).
      if (inflight.has(flightKey)) {
        const done = await inflight.get(flightKey).catch(() => null);
        if (done) {
          log("info", `api: параллельный повтор ${requestId} (${route}) — ждём первый, скрипт не запускаем`);
          return json(res, done.status, done.body, { "Idempotency-Replayed": "1", "Idempotency-Wait": "1" });
        }
      }
      const replay = idempotentResult(board, requestId);
      if (replay) {
        log("info", `api: повтор ${requestId} (${route}) — без выполнения`);
        return json(res, replay.status, replay.body, replay.headers);
      }
      // Пометка «выполняется» от другого процесса или от упавшего запуска:
      // скрипт мог ещё идти — второй раз не запускаем.
      if (idempotentPending(board, requestId)) {
        log("warn", `api: ${requestId} (${route}) ещё выполняется — повтор отклонён`);
        return json(res, 409, {
          ok: false,
          error: "request_in_progress",
          message: "запрос с этим requestId уже выполняется; повторите позже с тем же requestId",
          requestId,
        });
      }
      let args;
      let kind = route.slice(1);
      if (route === "/move") {
        const id = String(body.id ?? "").replace(/^#/, "").trim();
        const status = String(body.status ?? "").trim();
        if (id === "" || status === "") {
          return json(res, 400, { ok: false, error: "bad_request", message: "нужны id и status" });
        }
        args = [id, status];
        for (const [key, flag] of [
          ["owner", "--owner"],
          ["role", "--role"],
          ["note", "--note"],
          ["tokens", "--tokens"],
          ["branch", "--branch"],
          ["worktree", "--worktree"],
        ]) {
          if (typeof body[key] === "string" && body[key] !== "") args.push(flag, body[key]);
        }
        if (body.force === true) args.push("--force");
        if (body.noCommit === true) args.push("--no-commit");
        if (body.noBoard === true) args.push("--no-board");
      } else {
        const id = String(body.id ?? "").replace(/^#/, "").trim();
        if (id === "") return json(res, 400, { ok: false, error: "bad_request", message: "нужен id" });
        args = [id];
        for (const [key, flag] of [
          ["message", "--message"],
          ["branch", "--branch"],
          ["reason", "--reason"],
        ]) {
          if (typeof body[key] === "string" && body[key] !== "") args.push(flag, body[key]);
        }
        if (body.noMerge === true) args.push("--no-merge");
        if (body.dryRun === true) args.push("--dry-run");
      }
      // Захватываем requestId до запуска: параллельный дубль ждёт нашу карту
      // in-flight (этот процесс) или видит pending-пометку (другой процесс/сбой).
      let settle;
      const flight = new Promise((resolve) => {
        settle = resolve;
      });
      inflight.set(flightKey, flight);
      let done = { status: 500, body: { ok: false, error: "internal" } };
      try {
        try {
          markIdempotentPending(board, requestId, route);
        } catch {
          /* хранилище недоступно — всё равно выполняем; дубль поймает in-flight */
        }
        let result;
        try {
          result = await runScript(board, route === "/move" ? "task-move" : "task-commit", args);
        } catch (error) {
          result = { ok: false, code: 1, stdout: "", stderr: String(error?.message ?? error) };
        }
        const response = scriptResponse(result, kind);
        rememberIdempotent(board, requestId, response.status, response.body, route);
        try {
          appendEvent(board, {
            type: "api.request",
            actor: String(body.actor ?? ""),
            card: String(body.id ?? "").replace(/^#/, ""),
            detail: `${route} → ${response.status}`,
            requestId,
          });
        } catch {
          /* журнал — подсказка */
        }
        log(response.status < 400 ? "info" : "warn", `api: ${route} ${JSON.stringify(String(body.id ?? ""))} → ${response.status}`);
        done = { status: response.status, body: response.body };
        return json(res, response.status, response.body);
      } finally {
        inflight.delete(flightKey);
        settle(done);
      }
    }

    return json(res, 404, { ok: false, error: "not_found", message: "неизвестный путь API", routes: ["/health", "/metrics", "/cards", "/events", "/validate", "/move", "/commit"] });
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      try {
        json(res, 500, { ok: false, error: "internal", message: String(error?.message ?? error) });
      } catch {
        /* соединение уже закрыто */
      }
    });
  });

  const listen = (port = 0, host = "127.0.0.1") =>
    new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve(server.address());
      };
      server.once("error", onError);
      server.once("listening", onListening);
      // Только loopback: наружу API не выставлен и внешней auth не требует.
      server.listen(Number(port) || 0, host);
    });

  const close = () =>
    new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeAllConnections?.();
    });

  return { server, listen, close };
}
