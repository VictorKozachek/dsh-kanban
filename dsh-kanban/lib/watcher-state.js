/**
 * Файл состояния сторожа (`.kanban/.watcher-state.json`, ТЗ §5.4, карточка #098).
 *
 * Зачем отдельный модуль: состояние — это «какие наряды уже доставлены» (ключ
 * `id:status:updated`). Раньше его читали в начале обхода и целиком писали
 * обратно, поэтому два параллельных обхода (стартовый и по событию, или два
 * процесса) затирали ключи друг друга: ключ, добавленный одним, терялся при
 * записи другим — и наряд доставлялся повторно. Плюс старые ключи жили вечно.
 *
 * Здесь:
 *   - **версия** формата (`version`), старый плоский `{key: iso}` читается и
 *     мигрирует при первой записи;
 *   - **TTL** — ключи старше `stateTtlDays` (по умолчанию 14) выбрасываются;
 *   - **атомарная запись** — временный файл в том же каталоге + `rename`;
 *   - **merge без затирания** — `mergeWatcherState` читает свежий файл, применяет
 *     только `add`/`remove` и пишет результат, поэтому чужие ключи не теряются,
 *     а снятый ключ не «воскресает» от записи устаревшего снимка.
 */
import fs from "node:fs";
import path from "node:path";

/** Версия формата файла состояния. */
export const STATE_VERSION = 2;

/** TTL ключа по умолчанию: 14 дней (настройка `stateTtlDays` в строке плагина). */
export const DEFAULT_TTL_DAYS = 14;

/** TTL из строки плагина/настроек: положительное число дней или значение по умолчанию. */
export function stateTtlMs(options = {}) {
  const days = Number(options?.stateTtlDays);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_TTL_DAYS) * 24 * 60 * 60 * 1000;
}

/** Атомарная запись json: временный файл рядом + rename (читатель видит или старое, или новое). */
export function atomicWriteJson(file, value) {
  const target = String(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* временный файл мог не создаться */
    }
    throw error;
  }
}

/** ISO-время ключа или пусто, если значение не дата (мусор/битый файл). */
function timestampOf(value) {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== "string" || value.trim() === "") return "";
  return Number.isFinite(Date.parse(value)) ? value.trim() : "";
}

/**
 * Атомарно обновить произвольный json-объект (файловая очередь нарядов и
 * подобные карты): читаем СВЕЖИЙ файл, даём `updater` его изменить и пишем
 * обратно, только если объект изменился. Нужно, чтобы две параллельные доставки
 * не теряли записи друг друга: каждая применяет своё изменение к свежему файлу,
 * а не к снимку в памяти.
 *
 * @param file - путь к json-объекту.
 * @param updater - `(current) => current`; мутирует и возвращает объект.
 * @returns объект после обновления.
 */
export function updateJsonObject(file, updater) {
  let current = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(String(file), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed;
  } catch {
    current = {};
  }
  const before = JSON.stringify(current);
  const next = updater({ ...current });
  const result = next && typeof next === "object" && !Array.isArray(next) ? next : current;
  if (JSON.stringify(result) !== before) atomicWriteJson(file, result);
  return result;
}

/**
 * Прочитать состояние и привести к текущей форме.
 *
 * Понимает и старый плоский формат `{ "ключ": "2026-10-13T…" }`, и новый
 * `{ version, keys: { "ключ": "…" } }`. Ключи старше TTL и с нечитаемым
 * временем отбрасываются.
 *
 * @param file - `.kanban/.watcher-state.json`.
 * @param options - `{ now, ttlMs }`.
 * @returns `{ version, keys, migrated, pruned }`: `keys` — `ключ → ISO-время`.
 */
export function readWatcherState(file, { now = Date.now(), ttlMs = stateTtlMs() } = {}) {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(String(file), "utf8"));
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { version: STATE_VERSION, keys: {}, migrated: false, pruned: 0 };
  }
  const migrated = raw.version !== STATE_VERSION;
  const source = raw.keys && typeof raw.keys === "object" && !Array.isArray(raw.keys) ? raw.keys : raw;
  const keys = {};
  let pruned = 0;
  for (const [key, value] of Object.entries(source)) {
    if (key === "version" || key === "updatedAt") continue;
    const at = timestampOf(value);
    if (at === "") {
      pruned += 1;
      continue;
    }
    if (Date.parse(at) + ttlMs < now) {
      pruned += 1;
      continue;
    }
    keys[key] = at;
  }
  return { version: STATE_VERSION, keys, migrated, pruned };
}

/**
 * Слить изменения с файлом состояния и записать результат атомарно.
 *
 * Читает файл заново (а не полагается на снимок в памяти): ключи, которые
 * успел добавить другой обход/процесс, сохраняются. `remove` применяется к
 * свежему файлу, `add` — после него; устаревшие по TTL ключи вычищаются.
 *
 * @param file - `.kanban/.watcher-state.json`.
 * @param changes - `{ add: { key: iso|undefined }, remove: [key] }`.
 * @param options - `{ now, ttlMs }`.
 * @returns `{ version, keys }` — состояние после слияния.
 */
export function mergeWatcherState(file, changes = {}, { now = Date.now(), ttlMs = stateTtlMs() } = {}) {
  const current = readWatcherState(file, { now, ttlMs });
  const keys = { ...current.keys };
  for (const key of changes.remove ?? []) delete keys[key];
  for (const [key, at] of Object.entries(changes.add ?? {})) {
    if (String(key) === "") continue;
    keys[key] = timestampOf(at) || new Date(now).toISOString();
  }
  const value = { version: STATE_VERSION, updatedAt: new Date(now).toISOString(), keys };
  try {
    atomicWriteJson(file, value);
  } catch {
    /* состояние — подсказка, а не источник правды: не сохранилось, переживём */
  }
  return { version: STATE_VERSION, keys };
}
