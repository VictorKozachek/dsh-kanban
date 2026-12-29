/**
 * Метрики доски (ТЗ §5.7, карточка #101): `.kanban/.metrics.json`.
 *
 * Считаются из файлов доски и только читают их: карточки (слитый снимок с
 * рабочими деревьями), файловая очередь нарядов (`.watcher-pending.json`),
 * журнал событий (`.events/`) и `tracker` для YouTrack-расхождений.
 *
 * Что внутри: счётчики по статусам, WIP (`in-progress` + `in-review` +
 * `testing`, лимит из `.kanban/board.json` → `maxWip`, по умолчанию 3), возраст
 * карточек в статусе (от `since`, иначе `updated`), недоставленные наряды
 * (очередь: сколько, каких классов, сколько ждёт), трекерные расхождения
 * (`merged` без `tracker`/с заглушкой на доске, которая трекером пользуется) и
 * последнее событие журнала.
 *
 * Файл `.kanban/.metrics.json` — служебный (в git не едет), пишется атомарно.
 */
import fs from "node:fs";
import path from "node:path";

import { boardEventsRoot, lastEvent, listEventFiles } from "./events.js";
import { readBoardCards } from "./board-cards.js";
import { trackerIssues } from "./tracker.js";
import { atomicWriteJson } from "./watcher-state.js";
import { CANONICAL_STATUSES } from "./watcher-core.js";

/** Имя файла метрик рядом с состоянием сторожа. */
export const METRICS_FILE = ".metrics.json";

/** Версия схемы метрик. */
export const METRICS_VERSION = 1;

/** Статусы, которые считаются работой в процессе (WIP). */
export const WIP_STATUSES = ["in-progress", "in-review", "testing"];

/** Лимит WIP по умолчанию (протокол: 3 задачи в работе). */
export const DEFAULT_WIP_LIMIT = 3;

/** Файл метрик доски. */
export function metricsFile(root) {
  return path.join(boardEventsRoot(root), ".kanban", METRICS_FILE);
}

/** Лимит WIP из `.kanban/board.json` (`maxWip`/`wipLimit`), иначе 3. */
export function readWipLimit(root) {
  try {
    const board = JSON.parse(fs.readFileSync(path.join(String(root), ".kanban", "board.json"), "utf8"));
    for (const key of ["maxWip", "wipLimit", "wip"]) {
      const value = Number(board?.[key]);
      if (Number.isFinite(value) && value >= 0) return Math.floor(value);
    }
  } catch {
    /* нет board.json — умолчание */
  }
  return DEFAULT_WIP_LIMIT;
}

const HOUR = 60 * 60 * 1000;

function ageHoursOf(card, now) {
  const reference = String(card?.since ?? "").trim() !== "" ? card.since : card?.updated;
  const at = Date.parse(String(reference ?? ""));
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.round(((now - at) / HOUR) * 10) / 10);
}

function readPending(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(boardEventsRoot(root), ".kanban", ".watcher-pending.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Посчитать метрики доски. Только чтение: ничего не пишет.
 *
 * @param options - `{ root, now, wipLimit }`.
 * @returns объект метрик (схема выше).
 */
export function computeMetrics({ root, now = Date.now(), wipLimit } = {}) {
  const board = boardEventsRoot(root);
  const cards = readBoardCards(board) ?? [];
  const byStatus = {};
  for (const status of [...CANONICAL_STATUSES, "unknown"]) byStatus[status] = 0;
  const unknownStatus = [];
  const inWorktree = cards.filter((card) => card.source === "worktree").length;
  for (const card of cards) {
    const status = card.statusError ? "unknown" : String(card.status ?? "");
    if (status === "unknown") {
      unknownStatus.push({ id: card.id, raw: card.unknownStatus ?? card.rawStatus ?? "" });
      byStatus.unknown += 1;
    } else if (Object.prototype.hasOwnProperty.call(byStatus, status)) {
      byStatus[status] += 1;
    } else {
      unknownStatus.push({ id: card.id, raw: status });
      byStatus.unknown += 1;
    }
  }

  const limit = wipLimit ?? readWipLimit(board);
  const wipCards = cards
    .filter((card) => !card.statusError && WIP_STATUSES.includes(card.status))
    .map((card) => ({
      id: card.id,
      status: card.status,
      owner: card.owner ?? "",
      role: card.role ?? "",
      since: card.since ?? "",
      ageHours: ageHoursOf(card, now),
    }));

  const age = { byStatus: {} };
  for (const card of cards) {
    if (card.statusError) continue;
    const status = String(card.status ?? "");
    const hours = ageHoursOf(card, now);
    const bucket = (age.byStatus[status] ??= { count: 0, oldestHours: null, oldestId: "" });
    bucket.count += 1;
    if (hours !== null && (bucket.oldestHours === null || hours > bucket.oldestHours)) {
      bucket.oldestHours = hours;
      bucket.oldestId = card.id;
    }
  }

  const pending = readPending(board);
  const queue = Object.entries(pending).filter(([, item]) => item && typeof item === "object");
  const undeliveredByStatus = {};
  let oldestPendingHours = null;
  const entries = [];
  for (const [key, item] of queue) {
    const status = String(item.lastStatus || "failed");
    undeliveredByStatus[status] = (undeliveredByStatus[status] ?? 0) + 1;
    const at = Date.parse(String(item.lastAttemptAt ?? item.at ?? ""));
    if (Number.isFinite(at)) {
      const hours = Math.max(0, Math.round(((now - at) / HOUR) * 10) / 10);
      if (oldestPendingHours === null || hours > oldestPendingHours) oldestPendingHours = hours;
    }
    entries.push({
      key,
      cardId: item.cardId ?? "",
      status: item.status ?? "",
      attempts: Number(item.attempts ?? 0),
      lastStatus: status,
      lastError: String(item.lastError ?? ""),
      nextAttemptAt: item.nextAttemptAt ?? "",
    });
  }

  const tracker = trackerIssues(cards);
  const last = lastEvent(board);

  return {
    version: METRICS_VERSION,
    board,
    generatedAt: new Date(now).toISOString(),
    cards: {
      total: cards.length,
      byStatus,
      unknownStatus,
      inWorktree,
    },
    wip: {
      count: wipCards.length,
      limit,
      overLimit: limit > 0 && wipCards.length > limit,
      statuses: WIP_STATUSES,
      cards: wipCards,
    },
    age,
    undelivered: {
      count: queue.length,
      byStatus: undeliveredByStatus,
      oldestHours: oldestPendingHours,
      entries: entries.slice(0, 20),
    },
    tracker: {
      usesTracker: tracker.usesTracker,
      merged: tracker.merged,
      missing: tracker.missing,
      placeholder: tracker.placeholder,
      issues: tracker.issues,
    },
    events: {
      files: listEventFiles(board).length,
      lastAt: last?.at ?? null,
      lastType: last?.type ?? null,
    },
  };
}

/** Записать метрики атомарно в `.kanban/.metrics.json`. */
export function writeMetrics(root, metrics = computeMetrics({ root })) {
  atomicWriteJson(metricsFile(root), metrics);
  return metrics;
}

/** Прочитать последние записанные метрики (или `null`). */
export function readMetrics(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(metricsFile(root), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Причины, по которым метрики «плохие» (для `--check` и внешнего мониторинга). */
export function metricsIssues(metrics) {
  const issues = [];
  if (!metrics || typeof metrics !== "object") return issues;
  if (metrics.wip?.overLimit) issues.push(`WIP ${metrics.wip.count} > ${metrics.wip.limit}`);
  if ((metrics.undelivered?.count ?? 0) > 0) {
    const kinds = Object.entries(metrics.undelivered.byStatus ?? {})
      .map(([kind, count]) => `${kind}: ${count}`)
      .join(", ");
    issues.push(`недоставленных нарядов: ${metrics.undelivered.count}${kinds ? ` (${kinds})` : ""}`);
  }
  for (const issue of metrics.tracker?.issues ?? []) issues.push(issue.message);
  if ((metrics.cards?.unknownStatus?.length ?? 0) > 0) {
    issues.push(`карточек с неизвестным статусом: ${metrics.cards.unknownStatus.length}`);
  }
  return issues;
}

/** Короткая человекочитаемая сводка метрик. */
export function metricsSummary(metrics) {
  if (!metrics || typeof metrics !== "object") return "метрик нет";
  const byStatus = Object.entries(metrics.cards?.byStatus ?? {})
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${status}: ${count}`)
    .join(", ");
  const lines = [
    `доска: ${metrics.board}`,
    `карточек: ${metrics.cards?.total ?? 0}${byStatus ? ` (${byStatus})` : ""}`,
    `WIP: ${metrics.wip?.count ?? 0}/${metrics.wip?.limit ?? "?"}${metrics.wip?.overLimit ? " — ПРЕВЫШЕН" : ""}`,
    `очередь нарядов: ${metrics.undelivered?.count ?? 0}`,
    `tracker: merged ${metrics.tracker?.merged ?? 0}, без tracker ${metrics.tracker?.missing?.length ?? 0}, заглушек ${metrics.tracker?.placeholder?.length ?? 0}`,
    `события: файлов ${metrics.events?.files ?? 0}, последнее ${metrics.events?.lastType ?? "—"}`,
  ];
  return lines.join("\n");
}
