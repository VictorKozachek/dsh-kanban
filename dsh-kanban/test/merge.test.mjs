/**
 * Согласие половинок плагина: правило «какая запись свежее» есть и в клиентском
 * бандле (`__internals.isNewer`), и в host-половине (`lib/watcher-core.js`). Копий
 * две, потому что половины живут в разных модульных системах; этот тест следит,
 * чтобы они не разъехались.
 *
 * Запуск: node dsh-kanban/test/merge.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

import { CANONICAL_STATUSES as coreCanonical, COLUMN_IDS as coreColumnIds, isNewer as coreIsNewer, normalizeStatus as coreNormalize, parseCard as coreParseCard, parseStatus as coreParseStatus } from "../lib/watcher-core.js";

const source = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
let entry = null;
const sandbox = {
  window: { __ModuleLoader__: { load: (value) => { entry = value; } } },
  console,
  setTimeout,
  clearTimeout
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "client.js" });
// На загрузке бандлу нужен только React.createElement; хуки понадобятся рендеру,
// а нам здесь достаточно internals.
const react = {
  createElement: () => null,
  Fragment: Symbol("Fragment"),
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn()
};
const plugin = entry.factory((name) => {
  if (name === "react") return react;
  throw new Error("неожиданный require: " + name);
});
const clientIsNewer = plugin.__internals.isNewer;
const clientNormalize = plugin.__internals.normalizeStatus;
const clientParseCard = plugin.__internals.parseCard;

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`   ok: ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`   ПРОВАЛ: ${name}\n      ${error.message}`);
  }
}

const CASES = [
  ["свежее по updated", { updated: "2026-10-15T10:00:00Z", source: "main" }, { updated: "2026-10-14T10:00:00Z", source: "worktree" }, true],
  ["старая копия из ветки не побеждает", { updated: "2026-10-14T10:00:00Z", source: "worktree" }, { updated: "2026-10-15T10:00:00Z", source: "main" }, false],
  ["при равенстве выигрывает ветка", { updated: "2026-10-15T10:00:00Z", source: "worktree" }, { updated: "2026-10-15T10:00:00Z", source: "main" }, true],
  ["при равенстве main не побеждает", { updated: "2026-10-15T10:00:00Z", source: "main" }, { updated: "2026-10-15T10:00:00Z", source: "worktree" }, false],
  ["пустой updated у ветки побеждает", { source: "worktree" }, { source: "main" }, true],
  ["пустой updated у main проигрывает ветке", { source: "main" }, { source: "worktree" }, false],
  ["обе пустые — ветка", { updated: "", source: "worktree" }, { updated: "", source: "main" }, true],
  ["обе пустые — main", { updated: "", source: "main" }, { updated: "", source: "worktree" }, false],
  ["без полей — не ветка", {}, {}, false]
];

check("клиентский бандл отдаёт isNewer", () => {
  assert.equal(typeof clientIsNewer, "function");
  assert.equal(typeof coreIsNewer, "function");
});

for (const [name, candidate, current, expected] of CASES) {
  check(`половинки согласны: ${name}`, () => {
    const fromClient = clientIsNewer(candidate, current);
    const fromCore = coreIsNewer(candidate, current);
    assert.equal(fromClient, fromCore, `client ${fromClient}, core ${fromCore}`);
    assert.equal(fromCore, expected, `ожидалось ${expected}`);
  });
}

// Статус на доске терпим к регистру, пробелам и подчёркиваниям — дамп обязан совпадать.
const STATUS_CASES = [
  "backlog", "todo", "in-progress", "in-review", "testing", "ready", "merged", "blocked", "dropped",
  "Backlog", " BACKLOG ", "ready ", "  merged  ", "In Review", "IN_PROGRESS", "in_progress", "Dropped", "", null
];

// Закрытый словарь (ТЗ §5.2): вне списка — ошибка `unknown_status` в обеих половинах.
const UNKNOWN_CASES = ["wip", "doing", "заблокировано", "ревью", "тестирование", "слито", "hold", "closed", "нечто-своё"];

check("нормализация статуса совпадает с плагином", () => {
  for (const value of STATUS_CASES) {
    assert.equal(coreNormalize(value), clientNormalize(value), `на ${JSON.stringify(value)}`);
  }
});

check("неизвестный статус — ошибка unknown_status в обеих половинах", () => {
  for (const value of UNKNOWN_CASES) {
    let coreError = null;
    let clientError = null;
    try { coreNormalize(value); } catch (error) { coreError = error; }
    try { clientNormalize(value); } catch (error) { clientError = error; }
    assert.ok(coreError, `ядро приняло неизвестный статус ${JSON.stringify(value)}`);
    assert.ok(clientError, `клиент принял неизвестный статус ${JSON.stringify(value)}`);
    assert.equal(coreError.code, "unknown_status");
    assert.equal(clientError.code, "unknown_status", `на ${JSON.stringify(value)}`);
    assert.match(coreError.message, /допустимо|впишите один из статусов/);
    assert.match(clientError.message, /допустимо|впишите один из статусов/);
  }
});

check("легаси-синоним review совпадает в обеих половинах", () => {
  const core = coreParseStatus("review");
  const client = plugin.__internals.parseStatus("review");
  assert.equal(core.status, "in-review");
  assert.equal(client.status, "in-review");
  assert.equal(core.warning.code, "legacy_status_alias");
  assert.equal(client.warning.code, "legacy_status_alias");
  assert.throws(() => coreParseStatus("review", { allowLegacyAliases: false }), (error) => error.code === "unknown_status");
  assert.throws(() => plugin.__internals.parseStatus("review", { allowLegacyAliases: false }), (error) => error.code === "unknown_status");
});

check("легаси-синоним done — merged в обеих половинах", () => {
  const core = coreParseStatus("done");
  const client = plugin.__internals.parseStatus("done");
  assert.equal(core.status, "merged");
  assert.equal(client.status, "merged");
  assert.equal(core.warning.code, "legacy_status_alias");
  assert.equal(client.warning.code, "legacy_status_alias");
  assert.throws(() => coreParseStatus("done", { allowLegacyAliases: false }), (error) => error.code === "unknown_status");
});

check("канонический словарь совпадает в обеих половинах", () => {
  assert.deepEqual([...plugin.__internals.CANONICAL_STATUSES], [...coreCanonical]);
  assert.equal(coreCanonical.length, 9, "в словаре 9 статусов: 7 + blocked/dropped");
});

check("backlog — свой статус, а не синоним todo в обеих половинах", () => {
  for (const half of [coreNormalize, clientNormalize]) {
    assert.equal(half("backlog"), "backlog");
    assert.notEqual(half("backlog"), "todo");
  }
});

check("порядок колонок совпадает в обеих половинах", () => {
  const clientColumns = plugin.__internals.COLUMNS.map((column) => column.id);
  assert.deepEqual([...clientColumns], [...coreColumnIds], "клиент и ядро разошлись по колонкам");
  assert.equal(clientColumns[0], "backlog", "первая колонка — бэклог");
});

const CARD_TEXTS = [
  '---\nid: "001"\nstatus: "ready "\ntitle: Пробельный статус\n---\n',
  '---\nid: "002"\nstatus: In Review\ntitle: Регистр\n---\n',
  '---\nid: "003"\nstatus: blocked \ntitle: Заблокировано\n---\n',
  '---\nid: "004"\nstatus: in_progress\ntitle: Без кавычек\nupdated: 2026-10-15T10:00:00Z\n---\n',
  '---\nid: "005"\nstatus: backlog\ntitle: Из бэклога\nowner: ""\n---\n',
  '---\nid: "006"\nstatus: dropped\ntitle: Снято\n---\n'
];

// Сверяем не сырое значение, а колонку: каждая половина читает карточку сама и
// нормализует статус своей копией правила. У половин разные подписи парсера
// (клиентской нужен ещё имя файла), поэтому колонка — общая точка сравнения.
check("колонка карточки совпадает с плагином", () => {
  for (const text of CARD_TEXTS) {
    const fromCore = coreNormalize(coreParseCard(text).status);
    const fromClient = clientNormalize(clientParseCard("001.md", text).status);
    assert.equal(fromCore, fromClient, `на ${JSON.stringify(text.slice(0, 30))}`);
  }
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
