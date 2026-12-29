/**
 * YouTrack-хуки без токена (ТЗ §5.7, карточка #101).
 *
 * Плагин не ходит в YouTrack и не хранит токен: трекерные операции — дело
 * внешних инструментов (`tools/validate_cards.py`, `set-tracker.py`). Наша часть —
 * честно показать **расхождение**, которое внешний инструмент должен развязать:
 * карточка слита (`merged`), а `tracker` не заполнен или стоит заглушка `TBD` —
 * значит, State=Done в трекере ставить не по чему. Событие `card.merged` несёт
 * `tracker` и `trackerMissing`, чтобы внешний хук мог сам обновить трекер.
 *
 * Доски, которые трекером не пользуются (ни у одной карточки нет поля
 * `tracker`), не получают предупреждений: иначе каждый merged шумел бы.
 */

/** Поле карточки со ссылкой/идентификатором трекера. */
export const TRACKER_KEY = "tracker";

/** Заглушки вместо настоящего трекера. */
const PLACEHOLDER = /^(tbd|todo|none|n\/?a|—|-|\?)$/i;

/** Есть ли у карточки поле `tracker` (даже пустое). */
export function hasTrackerField(card) {
  return Boolean(card) && Object.prototype.hasOwnProperty.call(card, TRACKER_KEY);
}

/** Значение трекера строкой (пусто — не заполнен). */
export function trackerValue(card) {
  const value = card?.[TRACKER_KEY];
  return typeof value === "string" ? value.trim() : "";
}

/** Заглушка ли это (`TBD`, `—`, `todo`…) — настоящего id/ссылки нет. */
export function isPlaceholderTracker(value) {
  return PLACEHOLDER.test(String(value ?? "").trim());
}

/** Пользуется ли доска трекером: есть ли хоть у одной карточки поле `tracker`. */
export function boardUsesTracker(cards) {
  for (const card of cards ?? []) {
    if (hasTrackerField(card)) return true;
  }
  return false;
}

/**
 * Расхождения карточек с трекером.
 *
 * @param cards - карточки доски (после parseCard/snapshotCards).
 * @returns `{ usesTracker, merged, missing, placeholder, issues }`:
 *   `missing` — merged-карточки без `tracker`; `placeholder` — с заглушкой;
 *   `issues` — `{ card, kind, message }` для doctor/доски/metrics.
 */
export function trackerIssues(cards) {
  const list = [...(cards ?? [])];
  const usesTracker = boardUsesTracker(list);
  const merged = list.filter((card) => (card?.status ?? "") === "merged");
  const missing = [];
  const placeholder = [];
  const issues = [];
  if (!usesTracker) return { usesTracker, merged: merged.length, missing, placeholder, issues };
  for (const card of merged) {
    const id = String(card?.id ?? "");
    const value = trackerValue(card);
    if (value === "") {
      missing.push(id);
      issues.push({
        card: id,
        kind: "tracker_missing",
        message: `#${id} merged, но tracker не заполнен — State=Done в YouTrack не проставить`,
      });
      continue;
    }
    if (isPlaceholderTracker(value)) {
      placeholder.push(id);
      issues.push({
        card: id,
        kind: "tracker_placeholder",
        message: `#${id} merged, tracker «${value}» — заглушка, State=Done в YouTrack не проставить`,
      });
    }
  }
  return { usesTracker, merged: merged.length, missing, placeholder, issues };
}

/** Строки-предупреждения о трекере — для доски, doctor и диагностики. */
export function trackerWarnings(cards) {
  return trackerIssues(cards).issues.map((item) => item.message);
}
