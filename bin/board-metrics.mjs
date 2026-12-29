#!/usr/bin/env node
/**
 * Метрики доски (ТЗ §5.7, карточка #101): посчитать и записать
 * `.kanban/.metrics.json` (WIP, возраст в статусах, недоставленные наряды,
 * tracker-расхождения, последнее событие журнала).
 *
 *   node bin/board-metrics.mjs [--root DIR] [--json] [--no-write] [--check]
 *
 *   --root DIR   доска другого проекта (по умолчанию — доска этого набора);
 *   --json       напечатать JSON (метрики + issues);
 *   --no-write   только чтение: файл метрик не пишется (внешний read);
 *   --check      код 1, если WIP превышен, есть очередь нарядов, трекерные
 *                расхождения или неизвестные статусы, иначе 0.
 *
 * Коды выхода: 0 — посчитано/ок, 1 — --check нашёл проблемы или ошибка записи,
 * 2 — аргументы, 3 — нет доски.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computeMetrics, metricsIssues, metricsSummary, writeMetrics } from "../dsh-kanban/lib/metrics.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, "..");

let root = project;
let asJson = false;
let noWrite = false;
let check = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--root") {
    if (index + 1 >= args.length || String(args[index + 1]).startsWith("-")) {
      console.error("--root: значение начинается с «-» — похоже, путь забыт");
      process.exit(2);
    }
    root = path.resolve(String(args[index + 1]));
    index += 1;
  } else if (arg === "--json") {
    asJson = true;
  } else if (arg === "--no-write") {
    noWrite = true;
  } else if (arg === "--check") {
    check = true;
  } else if (arg === "-h" || arg === "--help") {
    console.log("Метрики доски: WIP, возраст в статусах, очередь нарядов, tracker.");
    console.log("  bin/board-metrics.sh [--root DIR] [--json] [--no-write] [--check]");
    process.exit(0);
  } else {
    console.error(`неизвестный аргумент: ${arg}`);
    process.exit(2);
  }
}

if (!fs.existsSync(path.join(root, ".kanban", "tasks"))) {
  console.error(`нет каталога карточек: ${path.join(root, ".kanban", "tasks")}`);
  process.exit(3);
}

const metrics = computeMetrics({ root });
const issues = metricsIssues(metrics);
if (!noWrite) {
  try {
    writeMetrics(root, metrics);
  } catch (error) {
    console.error(`метрики не записаны: ${error?.message ?? error}`);
    process.exit(1);
  }
}
if (asJson) console.log(JSON.stringify({ ...metrics, issues }, null, 2));
else {
  console.log(metricsSummary(metrics));
  if (issues.length > 0) console.log(`проблемы: ${issues.join("; ")}`);
}
process.exit(check && issues.length > 0 ? 1 : 0);
