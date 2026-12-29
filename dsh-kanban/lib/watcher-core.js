/**
 * Чистая часть сторожевого плагина доски (`dsh-kanban`, host-половина).
 *
 * Здесь нет ни файловой системы, ни сессий: только разбор карточек и решение
 * «когда и кому отправить наряд». Благодаря этому правила проверяются тестами
 * без запуска приложения, а host-обвязка (`lib/index.js`) остаётся тонкой.
 *
 * Идея: доска — это файлы, а роль узнаёт о работе только когда ей напишут.
 * Сторож сравнивает два снимка каталога `.kanban/tasks` и по переходу статуса
 * решает, кого будить.
 */

import path from "node:path";

/**
 * Самый глубокий наблюдаемый корень, содержащий `cwd` (или `null`).
 *
 * Порядок `roots` не должен решать, к какой доске относится сессия: доски могут
 * быть вложенными (компонентные проекты), и тогда родительская доска — тоже
 * наблюдаемый корень. Раньше возвращался первый совпавший корень, поэтому сессия
 * во вложенной доске считалась «вне доски» и наряд молча пропускался (issue #2).
 */
export function pickBoardRoot(roots, cwd) {
  if (typeof cwd !== "string" || cwd === "") return null;
  const target = path.resolve(cwd);
  let best = null;
  for (const entry of roots ?? []) {
    const root = path.resolve(String(entry));
    if (target !== root && !target.startsWith(root + path.sep)) continue;
    if (best === null || root.length > best.length) best = root;
  }
  return best;
}

/**
 * Похоже ли значение на id сессии DSH: `session-<uuid>` или просто `<uuid>`.
 *
 * В `owner` исторически попадали человекочитаемые метки («executor-skills
 * (DSH)»), и сторож пытался отправить такой «сессии» наряд: prompt падал
 * `session not found`, наряд навсегда оседал в `.watcher-pending.json`.
 * Такие владельцы надо не отправлять, а предупреждать (issue #2).
 */
/**
 * Путь исключён из обхода досок? Шаблоны — абсолютные или относительные пути,
 * поддерживают `*` (один сегмент) и `**` (любая глубина). Совпадение пути или
 * любого каталога внутри него: шаблон с `**` убирает клоны из tmp на любой глубине.
 */
export function isIgnoredPath(target, patterns = []) {
  const value = path.resolve(String(target));
  /** Глоб → regex: `**` с косой чертой — ноль и более сегментов, `**` — что угодно, `*` — сегмент. */
  const toRegex = (pattern) => {
    let out = "";
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i];
      if (ch === "*") {
        if (pattern[i + 1] === "*") {
          i += 1;
          if (pattern[i + 1] === "/") {
            i += 1;
            out += "(?:.*/)?";
          } else {
            out += ".*";
          }
        } else {
          out += "[^/]*";
        }
      } else if ("\\^$.|?+()[]{}".includes(ch)) {
        out += `\\${ch}`;
      } else {
        out += ch;
      }
    }
    return new RegExp(`^${out}(?:/.*)?$`);
  };
  for (const raw of patterns) {
    const pattern = String(raw ?? "").trim();
    if (pattern === "") continue;
    const abs = path.isAbsolute(pattern) ? pattern : path.resolve(pattern);
    try {
      if (toRegex(abs).test(value)) return true;
    } catch {
      /* битый шаблон не должен ломать обход */
    }
  }
  return false;
}

export function isSessionId(value) {
  if (typeof value !== "string") return false;
  const id = value.trim();
  return /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/**
 * Поля front matter, которые влияют на решение (остальное читает доска).
 * `updated` нужен для ключа доставки: по нему видно, что карточка ушла в статус
 * заново, а не осталась в нём с прошлого раза. `spec` — ссылка на спецификацию
 * (`.kanban/specs/<NNN>.md`): по ней видно, из какой нарезки задача.
 */
const FIELDS = ["id", "title", "status", "owner", "role", "spec", "updated", "note", "branch", "worktree", "tokens", "since"];

/**
 * Канонический (закрытый) словарь статусов карточки — ТЗ §5.2, бриф 001 п.2.
 *
 * Семь статусов конвейера плюс `blocked` и `dropped`. Других статусов нет:
 * неизвестное значение — ошибка `unknown_status`, а не молчаливый `backlog`/`todo`.
 */
export const CANONICAL_STATUSES = [
  "backlog",
  "todo",
  "in-progress",
  "in-review",
  "testing",
  "ready",
  "merged",
  "blocked",
  "dropped",
];

/**
 * Колонки доски — канонический словарь целиком: карточка с любым допустимым
 * статусом обязана встать в свою колонку, а не подмениться молча на `todo`.
 *
 * `dropped` — терминальный статус (архив, #096); на доске он последний и
 * карточку оттуда забирают в архив, но статус всё равно рендерится, а не теряется.
 */
export const COLUMN_IDS = [...CANONICAL_STATUSES];

/**
 * Легаси-синонимы на время перехода (решение владельца 03.12): `review` ещё
 * принимается как `in-review`, но с предупреждением `legacy_status_alias`.
 * `done` — полный синоним `merged` (без warning).
 * Флаг `allow_legacy_status_aliases` из `.kanban/board.json` (default `true` до
 * 1.0) выключает приём `review` — тогда он становится `unknown_status`.
 */
export const LEGACY_STATUS_ALIASES = { review: "in-review" };

/** Полные синонимы статуса без предупреждения (done = merged). */
export const STATUS_SYNONYMS = { done: "merged" };

/**
 * Приведение записи к канону: регистр, пробелы и подчёркивания — не отдельные
 * статусы, а свойства записи (`In Review`, `in_review` → `in-review`). Слова из
 * словаря это не расширяет: `wip` и `done` остаются `unknown_status`.
 */
export function normalizeStatusValue(raw) {
  return String(raw == null ? "" : raw).trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/** Ошибка закрытого словаря: `code: "unknown_status"`, подсказка — в `hint`. */
export class UnknownStatusError extends Error {
  constructor(raw, options = {}) {
    const value = normalizeStatusValue(raw);
    const alias = LEGACY_STATUS_ALIASES[value];
    const hint = alias
      ? `«${raw}» — легаси-синоним «${alias}», его приём выключен (allow_legacy_status_aliases: false) — впишите «${alias}»`
      : `впишите один из статусов: ${CANONICAL_STATUSES.join(", ")}`;
    super(`unknown_status: «${String(raw ?? "")}» — ${hint}`);
    this.name = "UnknownStatusError";
    this.code = "unknown_status";
    this.raw = String(raw ?? "");
    this.hint = hint;
  }
}

/**
 * Разобрать статус карточки по закрытому словарю.
 *
 * @param raw - значение `status` из карточки или аргумента CLI.
 * @param options - `{ allowLegacyAliases }`: `false` превращает легаси-синоним в
 *   `unknown_status` (флаг `.kanban/board.json` `allow_legacy_status_aliases`).
 * @returns `{ status, raw, warning }`: канонический статус и предупреждение о
 *   легаси-синониме (или `null`).
 * @throws UnknownStatusError — статуса нет в словаре.
 */
export function parseStatus(raw, options = {}) {
  const allowLegacy = options?.allowLegacyAliases !== false;
  const value = normalizeStatusValue(raw);
  // Пустой статус — не «неизвестный»: у карточки его просто ещё нет (новая
  // карточка до первого движения). Такую запись считаем `todo`, как и раньше.
  if (value === "") return { status: "todo", raw: String(raw ?? ""), warning: null };
  if (COLUMN_IDS.indexOf(value) >= 0) return { status: value, raw: String(raw ?? ""), warning: null };
  const synonym = STATUS_SYNONYMS[value];
  if (synonym) return { status: synonym, raw: String(raw ?? ""), warning: null };
  const legacy = LEGACY_STATUS_ALIASES[value];
  if (legacy && allowLegacy) {
    return {
      status: legacy,
      raw: String(raw ?? ""),
      warning: {
        code: "legacy_status_alias",
        raw: String(raw ?? ""),
        status: legacy,
        hint: `«${raw}» — легаси-синоним «${legacy}»: впишите канонический статус (флаг allow_legacy_status_aliases, default true до 1.0)`,
      },
    };
  }
  throw new UnknownStatusError(raw, options);
}

/**
 * Нормализация статуса: та же логика, что в клиентской половине
 * (`lib/client.js`, `__internals.normalizeStatus`). Половинки живут в разных
 * модульных системах, поэтому копий две; их согласие проверяет
 * `test/merge.test.mjs`.
 *
 * @throws UnknownStatusError — статус вне закрытого словаря.
 */
export function normalizeStatus(raw, options = {}) {
  return parseStatus(raw, options).status;
}

/**
 * Настройки разбора статусов из конфига доски (`.kanban/board.json`).
 *
 * @param boardConfig - разобранный `board.json` (битый/отсутствующий — `null`).
 * @returns `{ allowLegacyAliases }` для `parseStatus`.
 */
export function statusOptionsFromBoard(boardConfig) {
  const config = boardConfig && typeof boardConfig === "object" ? boardConfig : {};
  const flag = config.allow_legacy_status_aliases ?? config.allowLegacyStatusAliases;
  return { allowLegacyAliases: flag !== false };
}

/**
 * Разобрать карточку: front matter между первыми `---` плюс первый абзац задачи.
 *
 * @param text - содержимое файла карточки.
 * @returns Объект с полями из front matter (без кавычек) и флагом `broken`.
 */
export function parseCard(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { broken: true };
  const card = { broken: false };
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "---") break;
    const match = /^([A-Za-z_][A-Za-z0-9_]*):[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    if (!FIELDS.includes(key)) continue;
    let value = raw.trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    card[key] = value;
  }
  if (!card.id) return { broken: true };
  return card;
}

/**
 * Снять снимок доски: `id` → карточка.
 *
 * Статус приводится к канону здесь — на входе в снимок доски, как это делает GUI.
 * Неизвестный статус НЕ подменяется на `todo` (это и был баг AIF-91): карточка
 * получает `status: ""`, `unknownStatus` и `statusError` — её видно в UI/докторе,
 * но ни в одну колонку она не встаёт и наряда по ней нет. Легаси-синоним
 * (`review`) разворачивается с `statusWarning`.
 *
 * @param entries - пары `[имя файла, содержимое]`.
 * @param options - `{ allowLegacyAliases }` (см. `parseStatus`).
 * @returns Снимок карточек, по которому считается переход.
 */
export function snapshotCards(entries, options = {}) {
  const snapshot = new Map();
  for (const [name, text] of entries ?? []) {
    if (!String(name).endsWith(".md") || String(name) === "README.md") continue;
    const card = parseCard(text);
    if (card.broken) continue;
    card.rawStatus = card.status ?? "";
    try {
      const parsed = parseStatus(card.status, options);
      card.status = parsed.status;
      if (parsed.warning) card.statusWarning = parsed.warning;
    } catch (error) {
      if (!(error instanceof UnknownStatusError)) throw error;
      card.status = "";
      card.unknownStatus = error.raw;
      card.statusError = { code: error.code, message: error.message, hint: error.hint };
    }
    snapshot.set(String(card.id), card);
  }
  return snapshot;
}

/**
 * Ключ доставки: одна версия карточки в одном статусе объявляется один раз.
 *
 * Версия — это `updated`: карточка, побывавшая в статусе, вернувшаяся исполнителю
 * и снова пришедшая в тот же статус, обязана объявляться заново.
 *
 * @param card - карточка из снимка.
 * @param status - статус, о котором идёт наряд.
 * @returns Строковый ключ для файла состояния сторожа.
 */
/**
 * Какая запись карточки свежее. Та же логика, что в клиентской половине
 * (`lib/client.js`, `__internals.isNewer`): `updated` сравниваем лексикографически,
 * при равенстве выигрывает карточка из ветки. Половинки плагина живут в разных
 * модульных системах (классический скрипт против ESM), поэтому копий две — что они
 * не разъезжаются, проверяет `test/merge.test.mjs`.
 */
export function isNewer(candidate, current) {
  const left = String(candidate?.updated ?? "");
  const right = String(current?.updated ?? "");
  if (left && right) return left === right ? candidate.source === "worktree" : left > right;
  if (left) return true;
  if (right) return false;
  return candidate.source === "worktree";
}

export function deliveryKey(card, status) {
  return `${card?.id ?? ""}:${status ?? ""}:${card?.updated ?? ""}`;
}

/** Статусы, из которых возврат в работу означает «карточку вернула другая роль». */
const RETURNED_FROM = new Set(["in-review", "testing", "ready", "blocked"]);

function commandTail(card) {
  return `bin/task-move.sh ${card.id}`;
}

function notice(card, sessionId, text, kind) {
  return { cardId: card.id, sessionId, kind, text };
}

/**
 * Решить, кого будить по переходам между снимками.
 *
 * @param previous - снимок до изменения.
 * @param next - снимок после изменения.
 * @param options - `{ reviewer, verifier, dispatcher }` — id сессий ролей.
 * @returns Список нарядов `{cardId, sessionId, kind, text}` в порядке карточек.
 */
export function planNotices(previous, next, options = {}) {
  const notices = [];
  /** Абсолютный путь карточки: сессия должна открыть файл именно этой доски. */
  const board = typeof options?.board === "string" && options.board !== "" ? options.board.replace(/\/+$/, "") : "";
  const placeOf = (id) => (board ? `${board}/.kanban/tasks/${id}.md` : `.kanban/tasks/${id}.md`);
  const role = (name) => {
    const value = options?.[name];
    return typeof value === "string" && value.length > 0 ? value : null;
  };

  for (const [id, card] of next ?? []) {
    const before = previous?.get(id);
    const status = card.status ?? "";
    if (before && (before.status ?? "") === status) continue;
    if (!before && !status) continue;

    const place = placeOf(id);
    const title = card.title ? ` «${card.title}»` : "";

    if (status === "in-progress") {
      // Из очереди задачу берёт сам исполнитель — будить некого. А вот возврат
      // из ревью, тестов, ready или блокировки адресован владельцу карточки.
      if (!before || !RETURNED_FROM.has(before.status ?? "")) continue;
      if (!card.owner) continue;
      notices.push(
        notice(
          card,
          card.owner,
          `Доска: карточка #${id}${title} вернулась в работу из «${before.status}». ` +
            `Прочитай ${place} (замечания) и продолжай. Закончишь — ` +
            `${commandTail(card)} in-review --role worker --tokens auto --note "..."`,
          "returned",
        ),
      );
      continue;
    }

    if (status === "in-review") {
      const target = role("reviewer");
      if (!target || target === card.owner) continue;
      notices.push(
        notice(
          card,
          target,
          `Доска: карточка #${id}${title} ждёт ревью (${place}). ` +
            `Принял — ${commandTail(card)} testing --role reviewer --tokens auto --note "..."; ` +
            `есть замечания — впиши их в карточку и ${commandTail(card)} in-progress --role reviewer --note "..."`,
          "review",
        ),
      );
      continue;
    }

    if (status === "testing") {
      const target = role("verifier");
      if (!target || target === card.owner) continue;
      notices.push(
        notice(
          card,
          target,
          `Доска: карточка #${id}${title} ждёт тестирования (${place}). ` +
            `Прошло — ${commandTail(card)} ready --role verifier --tokens auto --note "..."; ` +
            `не прошло — впиши причину в карточку и ${commandTail(card)} in-progress --role verifier --note "..."`,
          "test",
        ),
      );
      continue;
    }

    if (status === "ready") {
      const target = role("dispatcher");
      if (!target) continue;
      notices.push(
        notice(
          card,
          target,
          `Доска: карточка #${id}${title} готова к слиянию: bin/task-commit.sh ${card.id}`,
          "merge",
        ),
      );
    }
  }

  // Наряд несёт статус карточки: по нему сторож отмечает доставку, чтобы не
  // повторять один и тот же наряд при перезапуске.
  for (const item of notices) {
    item.status = next.get(item.cardId)?.status ?? "";
  }

  return notices;
}
