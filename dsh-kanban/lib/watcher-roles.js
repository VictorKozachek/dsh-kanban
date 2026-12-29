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
import zlib from "node:zlib";

import { atomicWriteJson } from "./watcher-state.js";
import { splitFrames } from "./session-log.js";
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
 * Кеш пресетов сессий: `путь к логу → { mtimeMs, size, preset }`, общий для
 * всех досок процесса. Лог большой (у диспетчера — 12 МБ), поэтому один и тот
 * же файл декодируется один раз, пока не изменился его mtime/размер.
 */
const presetCache = new Map();
const presetStats = { reads: 0, bytesRead: 0 };

/** Сбросить кеш пресетов (тесты, смена DSH_HOME). */
export function resetPresetCache() {
  presetCache.clear();
  presetStats.reads = 0;
  presetStats.bytesRead = 0;
}

/** Диагностика кеша: сколько раз реально читали лог. */
export function presetCacheStats() {
  return { reads: presetStats.reads, bytesRead: presetStats.bytesRead, entries: presetCache.size };
}

/** Пресет из набора zstd-кадров: последнее `agent-preset/selected`, иначе базовая. */
function presetFromFrames(frames, baseline) {
  let preset = baseline;
  // Последнее событие выбора пресета: смотрим кадры с конца и не разбираем
  // остальные строки — полный `decodeLog` на 12-мегабайтном логе занимал секунды.
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    let text;
    try {
      text = zlib.zstdDecompressSync(frames[index]).toString("utf8");
    } catch {
      continue;
    }
    if (!text.includes("agent-preset/selected")) continue;
    let found = "";
    for (const line of text.split("\n")) {
      if (!line.includes("agent-preset/selected")) continue;
      try {
        const value = JSON.parse(line);
        if (value?.type === "agent-preset/selected" && typeof value?.data?.agentPreset === "string") found = value.data.agentPreset;
      } catch {
        /* не json — это текст сообщения, не событие */
      }
    }
    if (found !== "") return found;
  }
  return preset;
}

/** Пресет из полного лога: заголовок первого кадра и события. */
function readPresetFromBuffer(buffer) {
  const { frames, torn } = splitFrames(buffer);
  const consumed = Math.max(0, buffer.length - (torn ?? 0));
  if (frames.length === 0) return { preset: "", consumed: 0 };
  let headerPreset = "";
  try {
    const first = zlib.zstdDecompressSync(frames[0]).toString("utf8").split("\n")[0];
    const header = JSON.parse(first);
    if (typeof header?.agentPreset === "string") headerPreset = header.agentPreset;
  } catch {
    /* битый первый кадр — останемся без заголовка */
  }
  return { preset: presetFromFrames(frames, headerPreset), consumed };
}

/**
 * Пресет сессии из её лога: заголовок + последнее `agent-preset/selected`.
 *
 * Чтение кешируется по пути лога и его `mtime`/размеру, общий для всех досок
 * процесса: десятки досок с одними и теми же сессиями не декодируют один лог
 * заново, а повторный вызов в пределах кеша файл не читает. Живой лог только
 * дописывается, поэтому при росте файла дочитывается лишь хвост после уже
 * разобранных кадров (полное чтение — первый раз, после переписывания лога или
 * мусорного хвоста). Пусто — лога нет или пресет в нём не записан (старая
 * сессия) — это «не проверено», а не расхождение.
 */
export function presetOfLog(file) {
  const path_ = String(file);
  let stat;
  try {
    stat = fs.statSync(path_);
  } catch {
    presetCache.delete(path_);
    return "";
  }
  const cached = presetCache.get(path_);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.preset;

  // Лог только дописывается: если он вырос, читаем лишь хвост после уже
  // разобранных кадров и ищем событие в нём. Это дёшево даже для 12-МБ лога,
  // который живой диспетчер дописывает каждую секунду.
  if (cached && stat.size > cached.size && cached.offset > 0 && cached.offset <= stat.size) {
    let fd = null;
    try {
      fd = fs.openSync(path_, "r");
      const tailLength = stat.size - cached.offset;
      const tail = Buffer.alloc(tailLength);
      fs.readSync(fd, tail, 0, tailLength, cached.offset);
      const { frames, torn } = splitFrames(tail);
      const consumed = Math.max(0, tail.length - (torn ?? 0));
      if (frames.length > 0) {
        presetStats.reads += 1;
        presetStats.bytesRead += tailLength;
        const preset = presetFromFrames(frames, cached.preset);
        presetCache.set(path_, {
          mtimeMs: stat.mtimeMs,
          size: cached.offset + consumed,
          offset: cached.offset + consumed,
          preset,
        });
        return preset;
      }
    } catch {
      /* не удалось дочитать хвост — падаем в полное чтение */
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* уже закрыт */
        }
      }
    }
  }

  // Полное чтение: первый раз, после переписывания лога или мусорного хвоста.
  let buffer;
  try {
    buffer = fs.readFileSync(path_);
  } catch {
    return "";
  }
  presetStats.reads += 1;
  presetStats.bytesRead += buffer.length;
  const { preset, consumed } = readPresetFromBuffer(buffer);
  presetCache.set(path_, { mtimeMs: stat.mtimeMs, size: consumed, offset: consumed, preset });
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
  return checkRoleMapByMap({ map, manual, home, sessions });
}

/**
 * Сверка уже собранной карты с пресетами сессий. Вынесено отдельно, чтобы
 * десятки досок с одной и той же картой проверялись/кешировались один раз.
 *
 * @param options - `{ map, manual, home, sessions }`.
 * @returns `{ ok, map, manual, mismatches, unverified }`.
 */
export function checkRoleMapByMap({ map = {}, manual = [], home = defaultHome(), sessions = null } = {}) {
  // Индекс логов строится на вызов; вызовы дедуплицированы по карте ролей и
  // закешированы выше, так что readdir по сессиям не идёт на каждый обход доски.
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
    // В логе нет ни заголовочного пресета, ни событий выбора (старая сессия) —
    // проверить нечего: это «не проверено», а не «расхождение с пресетом ?».
    if (preset === "") {
      unverified.push({ role, sessionId });
      continue;
    }
    const actual = roleOfPreset(preset);
    if (actual !== role) {
      mismatches.push({ role, sessionId, preset, actual: actual ?? "", manual: manual.includes(role) });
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
