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
 * Кеш пресетов сессий, общий для всех досок процесса. Запись по пути лога:
 * `{ ino, mtimeMs, size, shallow, final, deep, scannedTo }`.
 *
 * Пресет — это ПОСЛЕДНЕЕ событие `agent-preset/selected` в логе, иначе
 * `header.agentPreset`. Поэтому «быстрый» ответ (голова + хвост) — только
 * оценка: он верен, если событие нашлось в хвосте (`final`), а иначе его может
 * перекрыть событие в середине лога. Точный ответ (`deep`) получается полным
 * проходом по кадрам — он дорог (12-МБ лог диспетчера ~0.2 с), поэтому
 * считается один раз и только когда он нужен: при расхождении-кандидате
 * (оценка не совпала с ожидаемой ролью), см. `checkRoleMapByMap`.
 */
const presetCache = new Map();
const presetStats = { reads: 0, bytesRead: 0, deep: 0 };

/** Сбросить кеш пресетов (тесты, смена DSH_HOME). */
export function resetPresetCache() {
  presetCache.clear();
  presetStats.reads = 0;
  presetStats.bytesRead = 0;
  presetStats.deep = 0;
}

/** Диагностика кеша: чтения логов, байты, число полных проходов. */
export function presetCacheStats() {
  return { reads: presetStats.reads, bytesRead: presetStats.bytesRead, deep: presetStats.deep, entries: presetCache.size };
}

/** Байты лога, которые смотрим быстро: голова (все её кадры) и хвост. */
const HEAD_PROBE_BYTES = 128 * 1024;
const TAIL_BYTES = 256 * 1024;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Последнее `agent-preset/selected` среди кадров; иначе `baseline`.
 * Смотрим кадры с конца и не разбираем остальные строки — `decodeLog` на
 * 12-мегабайтном логе занимал секунды.
 */
function presetFromFrames(frames, baseline) {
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
  return baseline;
}

/** Кадры из хвоста файла: хвост может начинаться с середины кадра — ищем магик. */
function framesFromSuffix(suffix) {
  const at = suffix.indexOf(ZSTD_MAGIC);
  if (at < 0) return { frames: [], torn: suffix.length };
  return splitFrames(suffix.subarray(at));
}

function readBytes(fd, position, length) {
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, read);
}

/** Пресет из заголовка (первый кадр лога). */
function headerPresetOf(frames) {
  try {
    const first = zlib.zstdDecompressSync(frames[0]).toString("utf8").split("\n")[0];
    const header = JSON.parse(first);
    return typeof header?.agentPreset === "string" ? header.agentPreset : "";
  } catch {
    return "";
  }
}

/**
 * Быстрый просмотр: все кадры головы (128 КБ) + хвост (256 КБ).
 *
 * `final` — ответ точный: либо событие нашлось в хвосте (это последнее событие
 * лога), либо файл целиком уместился в пробу головы. Иначе `shallow` — оценка
 * (последнее событие головы или заголовок), которая может устареть, если в
 * середине лога есть более позднее событие.
 *
 * @returns `{ shallow, final, scannedTo, bytes }`.
 */
function quickPreset(file, size) {
  const fd = fs.openSync(file, "r");
  try {
    const probeLength = Math.min(size, HEAD_PROBE_BYTES);
    const head = readBytes(fd, 0, probeLength);
    let bytes = head.length;
    const headParsed = splitFrames(head);
    const headFrames = headParsed.frames;
    const headerPreset = headFrames.length > 0 ? headerPresetOf(headFrames) : "";
    if (size <= probeLength) {
      // Файл целиком в пробе — последнее событие известно точно.
      return {
        shallow: presetFromFrames(headFrames, headerPreset),
        final: true,
        scannedTo: size - (headParsed.torn ?? 0),
        bytes,
      };
    }
    const tailLength = Math.min(size, TAIL_BYTES);
    const tail = readBytes(fd, size - tailLength, tailLength);
    bytes += tailLength;
    const tailParsed = framesFromSuffix(tail);
    // Событие в хвосте — последнее событие лога: точный ответ без полного прохода.
    const fromTail = presetFromFrames(tailParsed.frames, "");
    if (fromTail !== "") {
      return { shallow: fromTail, final: true, scannedTo: size - (tailParsed.torn ?? 0), bytes };
    }
    // Голова: ВСЕ кадры пробы, не только первые несколько — событие может лежать
    // в середине лога. Это оценка: более позднее событие может быть дальше.
    const fromHead = presetFromFrames(headFrames, "");
    return { shallow: fromHead !== "" ? fromHead : headerPreset, final: false, scannedTo: 0, bytes };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* уже закрыт */
    }
  }
}

/**
 * Полный проход по кадрам: последнее `agent-preset/selected` всего лога, иначе
 * заголовок. Возвращает также конец последнего целого кадра (`scannedTo`) —
 * чтобы дальше дочитывать только дописанный хвост.
 */
function deepPreset(file) {
  const buffer = fs.readFileSync(file);
  const { frames, torn } = splitFrames(buffer);
  const scannedTo = buffer.length - (torn ?? 0);
  if (frames.length === 0) return { preset: "", scannedTo, bytes: buffer.length };
  return { preset: presetFromFrames(frames, headerPresetOf(frames)), scannedTo, bytes: buffer.length };
}

/**
 * Дописать известное состояние по дописанному хвосту лога.
 *
 * Лог только дописывается: если файл тот же (inode) и вырос, новые события
 * могут быть только в дописанных кадрах. Возвращает новую запись кеша или
 * `null`, если дописанное не разобрать (тогда будет полный пересмотр).
 */
function extendPreset(file, stat, entry) {
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const chunk = readBytes(fd, entry.scannedTo, stat.size - entry.scannedTo);
    const { frames, torn } = splitFrames(chunk);
    if (chunk.length > 0 && frames.length === 0) return null;
    const found = presetFromFrames(frames, "");
    const scannedTo = entry.scannedTo + (chunk.length - (torn ?? 0));
    return {
      entry: {
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        shallow: found !== "" ? found : entry.shallow,
        // Найденное в дописанном — последнее событие (точный ответ); иначе
        // точность та же, что была: все кадры до scannedTo уже просмотрены.
        final: found !== "" ? true : entry.final,
        deep: found !== "" ? found : entry.deep,
        scannedTo,
      },
      bytes: chunk.length,
    };
  } catch {
    return null;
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

/**
 * Пресет сессии из её лога: последнее `agent-preset/selected`, иначе
 * `header.agentPreset`; пусто — лога нет или пресета в нём вовсе нет (старая
 * сессия, «не проверено»).
 *
 * По умолчанию ответ точный (`deep`): если быстрый просмотр не доказал, что
 * нашёл последнее событие, лог дочитывается полным проходом и результат
 * кешируется по `mtime`/размеру. С `{ shallow: true }` возвращается только
 * быстрая оценка — она годится, чтобы отсеять заведомо совпадающие роли и не
 * платить полным проходом там, где он не нужен.
 *
 * Кеш общий для всех досок процесса; при дописывании лога дочитывается только
 * хвост.
 */
export function presetOfLog(file, { shallow = false } = {}) {
  const path_ = String(file);
  let stat;
  try {
    stat = fs.statSync(path_);
  } catch {
    presetCache.delete(path_);
    return "";
  }
  let entry = presetCache.get(path_);
  // Дописанный живой лог: дочитываем только хвост.
  if (entry && entry.ino === stat.ino && stat.size > entry.size && entry.scannedTo > 0 && entry.scannedTo < stat.size) {
    const extended = extendPreset(path_, stat, entry);
    if (extended) {
      entry = extended.entry;
      presetStats.reads += 1;
      presetStats.bytesRead += extended.bytes;
      presetCache.set(path_, entry);
    } else {
      entry = null;
    }
  }
  const fresh = entry && entry.ino === stat.ino && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size;
  if (!fresh) {
    // Первый раз, файл переписан/укоротился: быстрый просмотр головы и хвоста.
    try {
      const quick = quickPreset(path_, stat.size);
      presetStats.reads += 1;
      presetStats.bytesRead += quick.bytes;
      entry = { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, shallow: quick.shallow, final: quick.final, deep: null, scannedTo: quick.scannedTo };
      presetCache.set(path_, entry);
    } catch {
      presetCache.delete(path_);
      return "";
    }
  }
  if (shallow) return entry.deep !== null ? entry.deep : entry.shallow;
  if (entry.deep !== null) return entry.deep;
  if (entry.final) {
    entry.deep = entry.shallow;
    return entry.deep;
  }
  // Оценка не доказана — полный проход (один раз на версию лога).
  try {
    const deep = deepPreset(path_);
    presetStats.deep += 1;
    presetStats.reads += 1;
    presetStats.bytesRead += deep.bytes;
    entry.deep = deep.preset;
    entry.scannedTo = deep.scannedTo;
    entry.final = true;
    presetCache.set(path_, entry);
    return deep.preset;
  } catch {
    return entry.shallow;
  }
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
    // Сначала быстрая оценка по голове и хвосту лога: если она уже совпадает с
    // ролью, полный проход не нужен. Если не совпадает — это кандидат на
    // расхождение, и его нельзя объявлять по оценке: событие в середине лога
    // (офлайн-смена пресета session-preset, затем ещё работа) может сделать
    // оценку устаревшей. Тогда лог просматривается полностью (один раз,
    // результат кешируется), и расхождение ставится только по точному пресету.
    const quick = presetOfLog(file, { shallow: true });
    // Ни заголовочного пресета, ни события в голове/хвосте — проверить нечего:
    // это «не проверено», а не «расхождение с пресетом ?».
    if (quick === "") {
      unverified.push({ role, sessionId });
      continue;
    }
    if (roleOfPreset(quick) === role) continue;
    const preset = presetOfLog(file);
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
    // Сверка отдаёт `sessionId`, агрегированный отчёт — `session`: поддерживаем оба.
    const session = item.sessionId ?? item.session ?? "";
    return `роль ${item.role}: сессия ${session} имеет пресет ${actual}${where}`;
  });
}
