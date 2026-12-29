/**
 * Карта ролей доски (`.kanban/.watcher-roles.json`) и сверка с пресетами
 * сессий (ТЗ §5.4, карточка #098).
 *
 * Карта ролей — это `роль → session-id`, по ней сторож адресует наряды. Её
 * заполняет автокарта по событиям `agent-preset/selected` (`lib/index.js`), а
 * ручные id из строки плагина главнее. Формат файла — плоский объект, это
 * контракт с `doctor` и `bin/session-preset.mjs`.
 *
 * Здесь же — проверка, что карта не разошлась с пресетами сессий: у сессии в
 * логе есть проекция `agentPreset` (заголовок + последнее
 * `agent-preset/selected`), и роль этой сессии должна совпадать с той, за
 * которую она записана в карте. Расхождение — предупреждение (диагностика,
 * лог, экран доски, doctor), а не молчаливый неверный адресат наряда.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { atomicWriteJson } from "./watcher-state.js";
import { readLog } from "./session-log.js";
import { sessionLogIndex } from "./resume.js";

/** Роли доски: id пресета совпадает с именем роли (допускаем префикс `preset-`). */
export const ROLES = ["dispatcher", "worker", "reviewer", "verifier"];

/** Файл автокарты ролей — рядом с состоянием сторожа, в `.gitignore`. */
export const ROLE_FILE = ".watcher-roles.json";

/** Роль по id пресета: `reviewer` и `preset-reviewer` — это одно и то же. */
export function roleOfPreset(agentPreset) {
  const name = String(agentPreset ?? "").replace(/^preset-/, "");
  return ROLES.includes(name) ? name : null;
}

/** Домашний каталог DSH: `DSH_HOME` или `~/.dsh`. */
export function defaultHome(env = process.env) {
  return env?.DSH_HOME ?? path.join(os.homedir(), ".dsh");
}

/** Прочитать карту ролей доски (битый/нет файла — пустой объект). */
export function readRoleMap(boardRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(String(boardRoot), ".kanban", ROLE_FILE), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const map = {};
    for (const role of ROLES) {
      if (typeof parsed[role] === "string" && parsed[role] !== "") map[role] = parsed[role];
    }
    return map;
  } catch {
    return {};
  }
}

/** Записать карту ролей атомарно (формат — тот же плоский объект). */
export function writeRoleMap(boardRoot, map) {
  const value = {};
  for (const role of ROLES) {
    if (typeof map?.[role] === "string" && map[role] !== "") value[role] = map[role];
  }
  atomicWriteJson(path.join(String(boardRoot), ".kanban", ROLE_FILE), value);
  return value;
}

/**
 * Эффективная карта ролей доски: ручные id из конфига главнее автокарты.
 *
 * @param options - `{ boardRoot, configured }`.
 * @returns `{ map, configured: [роли, заданные вручную] }`.
 */
export function effectiveRoleMap({ boardRoot, configured = {} } = {}) {
  const auto = readRoleMap(boardRoot);
  const map = {};
  const manual = [];
  for (const role of ROLES) {
    const fromConfig = typeof configured?.[role] === "string" ? configured[role] : "";
    const value = fromConfig !== "" ? fromConfig : auto[role] ?? "";
    if (value !== "") {
      map[role] = value;
      if (fromConfig !== "") manual.push(role);
    }
  }
  return { map, manual };
}

/**
 * Пресет сессии из её лога (проекция `agentPreset`: заголовок + последнее
 * событие `agent-preset/selected`). Пусто — лога нет или пресет не записан.
 */
export function presetOfLog(file) {
  const log = readLog(file);
  if (!log) return "";
  let preset = typeof log.header?.agentPreset === "string" ? log.header.agentPreset : "";
  for (const event of log.events ?? []) {
    if (event?.type === "agent-preset/selected" && typeof event?.data?.agentPreset === "string") {
      preset = event.data.agentPreset;
    }
  }
  return preset;
}

/**
 * Сверить карту ролей с пресетами сессий.
 *
 * @param options - `{ boardRoot, configured, home, sessions }`: `sessions` —
 *   готовый индекс `uuid → путь к логу` (иначе строится по `home`).
 * @returns `{ ok, map, manual, mismatches, unverified }`:
 *   `mismatches` — у сессии другой пресет, `unverified` — лога/сессии нет
 *   (проверить нельзя, это не расхождение).
 */
export function checkRoleMap({ boardRoot, configured = {}, home = defaultHome(), sessions = null } = {}) {
  const { map, manual } = effectiveRoleMap({ boardRoot, configured });
  const index = sessions ?? sessionLogIndex(home);
  const mismatches = [];
  const unverified = [];
  for (const [role, sessionId] of Object.entries(map)) {
    const uuid = String(sessionId).replace(/^session-/, "");
    const file = index.get(uuid);
    if (!file) {
      unverified.push({ role, sessionId });
      continue;
    }
    const preset = presetOfLog(file);
    const actual = roleOfPreset(preset);
    if (actual !== role) {
      mismatches.push({ role, sessionId, preset: preset || "?", actual: actual ?? "", manual: manual.includes(role) });
    }
  }
  return { ok: mismatches.length === 0, map, manual, mismatches, unverified };
}

/**
 * Человекочитаемые предупреждения о расхождении карты с пресетами — для UI и
 * диагностики. `null` в `actual` — у сессии не роль-пресет (standard и т.п.).
 */
export function roleMismatchLines(result) {
  return (result?.mismatches ?? []).map((item) => {
    const actual = item.actual === "" ? `«${item.preset}»` : `«${item.actual}»`;
    const where = item.manual ? " (ручной id в строке плагина)" : "";
    return `роль ${item.role}: сессия ${item.sessionId} имеет пресет ${actual}${where}`;
  });
}
