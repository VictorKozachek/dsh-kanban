/**
 * Host-служба кнопки «BOARD» (карточка #100, ТЗ §5.3).
 *
 * Плагин BOARD не генерирует: кнопка в доске вызывает внешний
 * `tools/kanban_sync.py` (если он найден), сверяет результат и отдаёт в GUI
 * короткий человеческий отчёт. Вся логика — в `lib/board-md.js`; здесь только
 * Remote-обвязка, развязка каталога сессии с корнем доски и замок записи.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { markRemoteMethod } from "./card-actions.js";
import { DEFAULT_TIMEOUT_MS, syncBoard } from "./board-md.js";

/** Ключ контекста и namespace Remote-службы: endpoint `<namespace>/refresh`. */
export const SERVICE_KEY = "kanbanBoardSync";
export const NAMESPACE = "kanbanBoardSync";

/** Предел текста для GUI: отчёт одна строка, обрезаем по-человечески. */
const MAX_MESSAGE = 400;

function shortText(value) {
  const text = String(value == null ? "" : value)
    .replace(/\s+/g, " ")
    .trim();
  return text.length <= MAX_MESSAGE ? text : text.slice(0, MAX_MESSAGE - 1) + "…";
}

/** Замок доски (`bin/board-lock.mjs`, #095): BOARD пишут внешние writer'ы. */
function withBoardLock(root, task) {
  const locker = path.join(String(root), "bin", "board-lock.mjs");
  if (!fs.existsSync(locker)) return task();
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [locker, "acquire", "--root", String(root), "--session", process.env.DSH_SESSION_ID ?? "", "--ttl", "120"],
      { encoding: "utf8", timeout: 5000 },
      (error, stdout) => {
        if (error) {
          resolve({ ok: false, locked: true, message: shortText("board_locked: доска занята другой записью: " + String(error.message ?? "")) });
          return;
        }
        const token = String(stdout ?? "").trim();
        const release = () => {
          if (token === "") return;
          execFile(process.execPath, [locker, "release", "--root", String(root), "--token", token], () => {});
        };
        Promise.resolve(task())
          .then((value) => {
            release();
            resolve(value);
          })
          .catch((error) => {
            release();
            resolve({ ok: false, message: shortText(error?.message ?? error) });
          });
      },
    );
  });
}

/** Короткая форма ответа: GUI не нужен весь stdout внешнего инструмента. */
function compact(outcome) {
  return {
    ok: outcome.ok === true,
    mode: outcome.mode ?? "refresh",
    tool: outcome.tool?.path ?? "",
    command: outcome.command ?? "",
    code: outcome.code ?? null,
    timedOut: outcome.timedOut === true,
    message: shortText(outcome.message ?? ""),
    diff: {
      available: outcome.diff?.available === true,
      present: outcome.diff?.present === true,
      changed: outcome.diff?.changed === true,
      wiped: outcome.diff?.wiped === true,
      removed: Number(outcome.diff?.removed ?? 0),
      added: Number(outcome.diff?.added ?? 0),
      lines: Number(outcome.diff?.lines ?? 0),
      snapshotLines: Number(outcome.diff?.snapshotLines ?? 0),
      snapshotAt: outcome.diff?.snapshotAt ?? "",
    },
    metadata: {
      titleEmpty: outcome.metadata?.titleEmpty === true,
      ownersMissing: Array.isArray(outcome.metadata?.ownersMissing) ? outcome.metadata.ownersMissing.slice(0, 5) : [],
    },
  };
}

/**
 * Служба канала: `refresh({ sessionId, mode })` — пересборка/сверка BOARD.
 *
 * Методы — обычные `async` с одним простым параметром (SRC-режим Gateway читает
 * имена параметров из исходника, деструктуризация не поддерживается).
 */
class BoardSyncService {
  constructor(options) {
    this.options = options ?? {};
  }

  async refresh(request) {
    const sessionId = request?.sessionId;
    const mode = request?.mode === "check" ? "check" : "refresh";
    let cwd = null;
    try {
      cwd = await this.options.resolveSessionCwd?.(sessionId);
    } catch (error) {
      return { ok: false, locked: false, message: shortText("не удалось определить каталог сессии: " + (error?.message ?? error)) };
    }
    if (typeof cwd !== "string" || cwd === "") {
      return { ok: false, locked: false, message: shortText("сессия не найдена: каталог сессии неизвестен") };
    }
    const root = this.options.resolveBoardRoot?.(cwd) ?? cwd;
    const config = this.options.config?.boardSync ? { boardSync: this.options.config.boardSync } : {};
    const timeoutMs = Number(this.options.timeoutMs) > 0 ? Number(this.options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const run = () => syncBoard({ root, config, mode, timeoutMs });
    const outcome = await withBoardLock(root, run);
    return compact(outcome);
  }
}

markRemoteMethod(BoardSyncService.prototype, "refresh");

export function registerBoardSyncService(ctx, options) {
  const service = new BoardSyncService(options);
  service.typertRemote = Object.freeze({ service, serviceKey: SERVICE_KEY, namespace: NAMESPACE });
  const dispose = ctx.provide(SERVICE_KEY, service);
  return { service, dispose };
}
