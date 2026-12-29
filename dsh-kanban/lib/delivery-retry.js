/**
 * Политика доставки нарядов: `agent-busy` — не сбой, ретраи с backoff,
 * файловая очередь как fallback (карточка #099, ТЗ §5.4/§12).
 *
 * Смысл: `sessionController.prompt` в режиме `queue` может ответить ошибкой
 * `session/agent-busy` — сессия занята субагентом. Это штатное состояние, а не
 * потеря наряда: наряд остаётся в очереди и повторяется с нарастающей паузой.
 * Ошибки делим на три класса:
 *
 *   - `busy` — сессия занята, ждём и повторяем (не permanent, не «сбой»);
 *   - `permanent` — получатель недоступен навсегда (сессия удалена, subagent
 *     routing, залоченный пресет): повторять бессмысленно, наряд снимается;
 *   - `failed` — прочая ошибка (сеть, таймаут, отказ): повторяем с backoff, а
 *     если не вышло — наряд остаётся в файловой очереди до следующего тика.
 *
 * Модуль чистый (без fs/сети), чтобы политику можно было проверить без стенда.
 */

/** Повторов после первой попытки внутри одной доставки. */
export const DEFAULT_RETRIES = 3;

/** База экспоненциального backoff: 1 с, 2 с, 4 с… */
export const DEFAULT_BACKOFF_MS = 1000;

/** Потолок паузы между повторами (в том числе для файловой очереди). */
export const DEFAULT_BACKOFF_MAX_MS = 60_000;

/** Период тика файловой очереди: как часто проверять `nextAttemptAt`. */
export const DEFAULT_RETRY_TICK_MS = 30_000;

/** Настройки доставки из строки плагина (нечисловое/отрицательное — умолчание). */
export function deliverySettings(config = {}) {
  const int = (value, fallback, min) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= min ? Math.floor(number) : fallback;
  };
  return {
    retries: int(config?.deliveryRetries, DEFAULT_RETRIES, 0),
    backoffMs: int(config?.deliveryBackoffMs, DEFAULT_BACKOFF_MS, 0),
    backoffMaxMs: int(config?.deliveryBackoffMaxMs, DEFAULT_BACKOFF_MAX_MS, 0),
    retryTickMs: int(config?.deliveryRetryTickMs, DEFAULT_RETRY_TICK_MS, 1),
  };
}

/**
 * Класс ошибки prompt.
 *
 * @param error - ошибка, которую бросил `sessionController.prompt`.
 * @returns `{ kind: "busy"|"permanent"|"failed", busy, permanent, message }`.
 */
export function classifyPromptError(error) {
  const message = String(error?.message ?? error ?? "");
  const code = String(error?.code ?? "");
  const text = `${code} ${message}`;
  // agent-busy: сессия занята субагентом — штатное состояние, ждём.
  if (/agent[-_/\s]?busy|agent busy|session busy|busy/i.test(text)) {
    return { kind: "busy", busy: true, permanent: false, message };
  }
  // Получатель недоступен навсегда: удалённая/архивная сессия, subagent-роутинг,
  // залоченный пресет. Повторять — только копить очередь.
  if (/subagent|session\/not-found|not found|agent-preset\/locked/i.test(text)) {
    return { kind: "permanent", busy: false, permanent: true, message };
  }
  return { kind: "failed", busy: false, permanent: false, message };
}

/**
 * Пауза перед повтором `attempt` (1 — после первой неудачи): экспонента от
 * базы с потолком. Без джиттера: поведение должно быть предсказуемым в тестах.
 */
export function retryDelayMs(attempt, settings = {}) {
  const base = Number.isFinite(settings?.backoffMs) ? Math.max(0, settings.backoffMs) : DEFAULT_BACKOFF_MS;
  const max = Number.isFinite(settings?.backoffMaxMs) ? Math.max(base, settings.backoffMaxMs) : Math.max(base, DEFAULT_BACKOFF_MAX_MS);
  const index = Math.max(1, Math.floor(Number(attempt) || 1));
  // 2^index может переполнить Number на огромных значениях — ограничиваем сдвиг.
  const factor = 2 ** Math.min(index - 1, 30);
  return Math.min(max, base * factor);
}

/** Время следующего повтора (ISO) через `delayMs` от `now`. */
export function nextAttemptIso(delayMs, now = Date.now()) {
  return new Date(now + Math.max(0, Number(delayMs) || 0)).toISOString();
}

/** Человекочитаемая причина для pending/лога/diag. */
export function deliveryReason(kind, message) {
  if (kind === "busy") return `сессия занята (agent-busy): ${message}`;
  if (kind === "permanent") return `получатель недоступен: ${message}`;
  if (kind === "timeout") return `таймаут доставки: ${message}`;
  return `ошибка доставки: ${message}`;
}
