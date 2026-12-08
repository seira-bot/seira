// Synthetic whiteboard writes on a full board. Never import config before isolating data.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { WHITEBOARD_LIMITS } from "../shared/whiteboard.ts";
import { createWhiteboardHost } from "../server/host/whiteboard-host.ts";

const L = WHITEBOARD_LIMITS;
const PERSON = { kind: "person", id: "bench" } as const;
const WRITES = 200;
const BUDGET_MS = 50;
const directory = mkdtempSync(join(tmpdir(), "seira-whiteboard-bench-"));
const host = createWhiteboardHost({ dataDir: directory, emit: () => {} });
const percentile = (values: number[], p: number) => Number([...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!.toFixed(2));

try {
  const board = host.create({ threadId: "bench", creator: PERSON });
  const pageCount = Math.ceil(L.elementsPerBoard / L.elementsPerPage);
  const pages = host.setPages(board.id, Array.from({ length: pageCount }, (_, i) => ({ name: `Page ${i + 1}` })));
  if (!pages || "ok" in pages) throw new Error("setPages failed");
  const pageIds = pages.pages.map((page) => page.id);

  const ids: string[] = [];
  for (let start = 0; start < L.elementsPerBoard; start += L.opsPerWrite) {
    const ops = Array.from({ length: L.opsPerWrite }, (_, i) => {
      const n = start + i;
      return { op: "add", element: { type: "sticky", page: pageIds[Math.floor(n / L.elementsPerPage)], x: (n % 100) * 120, y: Math.floor(n / 100) * 100, w: 100, h: 80, text: `note ${n}`, color: "yellow" } };
    });
    const out = host.write(board.id, { ops }, PERSON);
    if (!out.ok) throw new Error(`seed refused: ${JSON.stringify(out.refused[0])}`);
    ids.push(...out.result.added);
  }

  const timings: number[] = [];
  for (let w = 0; w < WRITES; w++) {
    const ops = Array.from({ length: L.opsPerWrite }, (_, i) => ({ op: "update", id: ids[(w * 997 + i * 89) % ids.length], set: { text: `edit ${w}.${i}` } }));
    const at = performance.now();
    const out = host.write(board.id, { ops }, PERSON);
    timings.push(performance.now() - at);
    if (!out.ok) throw new Error(`write refused: ${JSON.stringify(out.refused[0])}`);
  }
  const p95 = percentile(timings, 0.95);
  console.log(JSON.stringify({ benchmark: "whiteboard-write", node: process.version, elements: ids.length, writes: WRITES, opsPerWrite: L.opsPerWrite, p50Ms: percentile(timings, 0.5), p95Ms: p95, maxMs: percentile(timings, 1), budgetMs: BUDGET_MS, scope: "host.write: validation, commit and frame build on a real SQLite file. Not HTTP." }));
  if (p95 > BUDGET_MS) {
    console.error(`p95 ${p95} ms is over the ${BUDGET_MS} ms budget`);
    process.exitCode = 1;
  }
} finally {
  host.close();
  rmSync(directory, { recursive: true, force: true });
}
