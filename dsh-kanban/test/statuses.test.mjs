/**
 * Закрытый словарь статусов (ТЗ §5.2, карточка #094, бриф 001 п.2).
 *
 * Проверяем поведение, а не реализацию:
 *   - 9 канонических статусов принимаются обеими половинами плагина;
 *   - неизвестный статус — ошибка `unknown_status` с подсказкой, а не «молча todo»;
 *   - легаси-синоним `review` разворачивается в `in-review` с предупреждением, а с
 *     флагом `allow_legacy_status_aliases: false` становится той же ошибкой;
 *   - карточка с неизвестным статусом не попадает в колонку и не даёт наряда;
 *   - клиентская половина показывает такую карточку проблемой (видно пользователю).
 *
 * Запуск: node dsh-kanban/test/statuses.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

import {
  CANONICAL_STATUSES,
  COLUMN_IDS,
  UnknownStatusError,
  normalizeStatus,
  parseCard,
  parseStatus,
  planNotices,
  snapshotCards,
  statusOptionsFromBoard
} from "../lib/watcher-core.js";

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

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`   ok: ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`   ПРОВАЛ: ${name}\n      ${error.message}`);
  }
}

/** Клиентская половина: тот же приём, что в parse/merge тестах. */
function loadClient() {
  const source = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  let entry = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: (value) => { entry = value; } } },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    JSON
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "client.js" });
  const react = {
    createElement: () => null,
    Fragment: Symbol("Fragment"),
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn()
  };
  return entry.factory((name) => {
    if (name === "react") return react;
    throw new Error("неожиданный require: " + name);
  });
}

const client = loadClient();

check("словарь закрыт: девять статусов, порядок и колонки совпадают", () => {
  assert.deepEqual([...CANONICAL_STATUSES], [
    "backlog",
    "todo",
    "in-progress",
    "in-review",
    "testing",
    "ready",
    "merged",
    "blocked",
    "dropped"
  ]);
  assert.deepEqual([...COLUMN_IDS], [...CANONICAL_STATUSES], "колонки — весь канонический словарь");
  assert.equal(COLUMN_IDS[COLUMN_IDS.length - 1], "dropped", "dropped — последняя колонка");
  assert.deepEqual([...client.__internals.CANONICAL_STATUSES], [...CANONICAL_STATUSES], "клиент и ядро разошлись");
});

check("каждый из девяти статусов принимается в любой записи (регистр, пробелы, подчёркивания)", () => {
  for (const status of CANONICAL_STATUSES) {
    assert.equal(normalizeStatus(status), status);
    assert.equal(normalizeStatus(` ${status.toUpperCase()} `), status);
    assert.equal(normalizeStatus(status.replace(/-/g, "_")), status);
  }
});

check("done — легаси-алиас на merged с предупреждением", () => {
  const parsed = parseStatus("done");
  assert.equal(parsed.status, "merged");
  assert.equal(parsed.warning.code, "legacy_status_alias");
});

check("неизвестный статус — ошибка unknown_status с подсказкой", () => {
  for (const value of ["wip", "hold", "заблокировано", "review!", "archive", "not-a-status"]) {
    assert.throws(
      () => normalizeStatus(value),
      (error) => {
        assert.equal(error.code, "unknown_status", `код на «${value}»`);
        assert.ok(error instanceof UnknownStatusError, "тип ошибки");
        assert.equal(error.raw, value, "сырое значение сохраняется");
        assert.match(error.message, /^unknown_status: /, "сообщение начинается с кода");
        assert.ok(error.message.includes("backlog") && error.message.includes("dropped"), "в подсказке — весь словарь");
        assert.ok(error.hint.includes("впишите один из статусов"), "подсказка о том, что делать");
        return true;
      },
      `неизвестный статус «${value}» принят без ошибки`
    );
  }
});

check("пустой статус — не ошибка: карточка без статуса считается очередью", () => {
  assert.equal(normalizeStatus(""), "todo");
  assert.equal(normalizeStatus(null), "todo");
  assert.equal(normalizeStatus(undefined), "todo");
  assert.equal(normalizeStatus("   "), "todo");
});

check("легаси-синоним review: in-review с предупреждением legacy_status_alias", () => {
  const parsed = parseStatus("review");
  assert.equal(parsed.status, "in-review");
  assert.equal(parsed.raw, "review");
  assert.ok(parsed.warning, "должно быть предупреждение");
  assert.equal(parsed.warning.code, "legacy_status_alias");
  assert.equal(parsed.warning.status, "in-review");
  assert.match(parsed.warning.hint, /allow_legacy_status_aliases/);
  // Нотация (регистр/пробелы) тот же warning: словарь не расширяется, а запись приводится.
  assert.equal(parseStatus(" Review ").status, "in-review");
  assert.equal(parseStatus(" Review ").warning.code, "legacy_status_alias");
});

check("с allow_legacy_status_aliases: false синоним review — та же ошибка unknown_status", () => {
  assert.throws(
    () => parseStatus("review", { allowLegacyAliases: false }),
    (error) => error.code === "unknown_status" && error.hint.includes("review"),
    "выключенный флаг должен давать unknown_status"
  );
});

check("флаг читается из board.json (default true до 1.0)", () => {
  assert.equal(statusOptionsFromBoard(null).allowLegacyAliases, true, "нет конфига — default true");
  assert.equal(statusOptionsFromBoard({}).allowLegacyAliases, true, "пустой конфиг — default true");
  assert.equal(statusOptionsFromBoard({ allow_legacy_status_aliases: false }).allowLegacyAliases, false);
  assert.equal(statusOptionsFromBoard({ allow_legacy_status_aliases: true }).allowLegacyAliases, true);
  assert.equal(statusOptionsFromBoard({ allowLegacyStatusAliases: false }).allowLegacyAliases, false, "camelCase");
  assert.equal(statusOptionsFromBoard({ allow_legacy_status_aliases: "нет" }).allowLegacyAliases, true, "не false — значит true");
});

check("snapshotCards: неизвестный статус не подменяется на todo и виден как ошибка", () => {
  const snapshot = snapshotCards([
    ["001.md", '---\nid: "001"\nstatus: wip\ntitle: Сломанный\n---\n'],
    ["002.md", '---\nid: "002"\nstatus: todo\ntitle: Живой\n---\n']
  ]);
  const broken = snapshot.get("001");
  assert.ok(broken, "карточка должна остаться в снимке");
  assert.equal(broken.status, "", "у неизвестного статуса нет колонки");
  assert.equal(broken.rawStatus, "wip", "сырое значение сохраняется");
  assert.equal(broken.unknownStatus, "wip");
  assert.equal(broken.statusError.code, "unknown_status");
  assert.match(broken.statusError.message, /unknown_status/);
  assert.ok(broken.statusError.hint, "подсказка видна вызывающему");
  assert.equal(snapshot.get("002").status, "todo", "соседние карточки не задеты");
  assert.equal(broken.broken, false, "карточка не считается битой");
});

check("snapshotCards: легаси-синоним разворачивается с предупреждением", () => {
  const card = snapshotCards([["003.md", '---\nid: "003"\nstatus: review\ntitle: Из ревью\n---\n']]).get("003");
  assert.equal(card.status, "in-review");
  assert.equal(card.statusWarning.code, "legacy_status_alias");
  const strict = snapshotCards(
    [["004.md", '---\nid: "004"\nstatus: review\ntitle: Из ревью\n---\n']],
    { allowLegacyAliases: false }
  ).get("004");
  assert.equal(strict.status, "");
  assert.equal(strict.statusError.code, "unknown_status");
});

check("snapshotCards: карточка без статуса считается очередью, битая — пропускается", () => {
  const snapshot = snapshotCards([
    ["005.md", '---\nid: "005"\ntitle: Без статуса\n---\n'],
    ["broken.md", "не карточка"]
  ]);
  assert.equal(snapshot.get("005").status, "todo");
  assert.equal(snapshot.has("broken"), false, "карточку без id/фронт-маттера не берём");
});

check("наряда по карточке с неизвестным статусом нет", () => {
  const before = snapshotCards([["001.md", '---\nid: "001"\nstatus: todo\ntitle: Была в очереди\n---\n']]);
  const after = snapshotCards([["001.md", '---\nid: "001"\nstatus: wip\ntitle: Сломанный\n---\n']]);
  const notices = planNotices(before, after, { reviewer: "session-r", verifier: "session-v", dispatcher: "session-d" });
  assert.deepEqual(notices, [], "неизвестный статус не должен будить ни одну роль");
});

// ── клиентская половина ──────────────────────────────────────────────────────

check("клиент: parseCard отдаёт статус, ошибку и предупреждение", () => {
  const { parseCard: clientParseCard } = client.__internals;
  const broken = clientParseCard("001.md", '---\nid: "001"\nstatus: wip\ntitle: Сломанный\n---\n');
  assert.equal(broken.status, "", "у неизвестного статуса нет колонки");
  assert.equal(broken.rawStatus, "wip");
  assert.equal(broken.statusError.code, "unknown_status");
  assert.match(broken.statusError.message, /unknown_status/);

  const legacy = clientParseCard("002.md", '---\nid: "002"\nstatus: review\ntitle: Из ревью\n---\n');
  assert.equal(legacy.status, "in-review");
  assert.equal(legacy.statusWarning.code, "legacy_status_alias");

  const dropped = clientParseCard("003.md", '---\nid: "003"\nstatus: dropped\ntitle: Снято\n---\n');
  assert.equal(dropped.status, "dropped", "dropped рендерится, а не теряется");

  const strict = clientParseCard("004.md", '---\nid: "004"\nstatus: review\ntitle: Из ревью\n---\n', {
    allowLegacyAliases: false
  });
  assert.equal(strict.statusError.code, "unknown_status", "клиент уважает флаг");
});

await checkAsync("клиент: загрузчик отдаёт неизвестный статус проблемой, а легаси — предупреждением", async () => {
  const files = {
    ".kanban/tasks/001.md": '---\nid: "001"\nstatus: wip\ntitle: Сломанный\n---\n',
    ".kanban/tasks/002.md": '---\nid: "002"\nstatus: review\ntitle: Из ревью\n---\n',
    ".kanban/tasks/003.md": '---\nid: "003"\nstatus: dropped\ntitle: Снято\n---\n'
  };
  const remote = {
    workspaceFiles: {
      list: async () => ({
        ok: true,
        value: {
          path: ".kanban/tasks",
          truncated: false,
          entries: Object.keys(files).map((path) => ({ name: path.split("/").pop(), type: "file", size: 10 }))
        }
      }),
      read: async (_sessionId, path) =>
        path in files
          ? { ok: true, value: { text: files[path], lines: 5, eof: true, version: "v1" } }
          : { ok: false, error: { code: "workspace-file/not-found" } }
    }
  };
  const loader = client.__internals.createLoader(remote);
  const result = await loader("session-1");
  assert.equal(result.ok, true);
  const byId = Object.fromEntries(result.value.cards.map((card) => [card.id, card]));
  assert.equal(byId["001"].status, "", "неизвестный статус не становится todo");
  assert.equal(byId["001"].statusError.code, "unknown_status");
  assert.ok(
    result.value.problems.some((text) => text.includes("unknown_status") && text.includes("001")),
    "ошибка видна в problems (UI: баннер)"
  );
  assert.equal(byId["002"].status, "in-review", "легаси-синоним принят");
  assert.equal(byId["002"].statusWarning.code, "legacy_status_alias");
  assert.equal(byId["003"].status, "dropped", "dropped пришёл в свою колонку");
});

await checkAsync("клиент: board.json с allow_legacy_status_aliases:false делает review ошибкой", async () => {
  const files = {
    ".kanban/board.json": '{"allow_legacy_status_aliases": false}\n',
    ".kanban/tasks/001.md": '---\nid: "001"\nstatus: review\ntitle: Из ревью\n---\n'
  };
  const remote = {
    workspaceFiles: {
      list: async () => ({
        ok: true,
        value: { path: ".kanban/tasks", truncated: false, entries: [{ name: "001.md", type: "file", size: 10 }] }
      }),
      read: async (_sessionId, path) =>
        path in files
          ? { ok: true, value: { text: files[path], lines: 3, eof: true, version: "v1" } }
          : { ok: false, error: { code: "workspace-file/not-found" } }
    }
  };
  const result = await client.__internals.createLoader(remote)("session-1");
  const card = result.value.cards.find((item) => item.id === "001");
  assert.equal(card.status, "", "с выключенным флагом карточка вне колонок");
  assert.equal(card.statusError.code, "unknown_status");
  assert.ok(result.value.problems.some((text) => text.includes("unknown_status")));
});

await checkAsync("клиент: по умолчанию (нет board.json) легаси-синоним принимается", async () => {
  const files = { ".kanban/tasks/001.md": '---\nid: "001"\nstatus: review\ntitle: Из ревью\n---\n' };
  const remote = {
    workspaceFiles: {
      list: async () => ({
        ok: true,
        value: { path: ".kanban/tasks", truncated: false, entries: [{ name: "001.md", type: "file", size: 10 }] }
      }),
      read: async (_sessionId, path) =>
        path in files
          ? { ok: true, value: { text: files[path], lines: 3, eof: true, version: "v1" } }
          : { ok: false, error: { code: "workspace-file/not-found" } }
    }
  };
  const result = await client.__internals.createLoader(remote)("session-1");
  const card = result.value.cards.find((item) => item.id === "001");
  assert.equal(card.status, "in-review");
  // Массив создан в песочнице vm, поэтому сравниваем длину, а не прототип.
  assert.equal(result.value.problems.length, 0, "предупреждение — не ошибка чтения");
});

console.log(`\nвсего: ${passed} ok, ${failed} провал(ов)`);
process.exit(failed > 0 ? 1 : 0);
