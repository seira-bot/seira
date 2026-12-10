import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";

import { flushAdminActivity, readAdminActivityRange } from "../../server/admin-activity.ts";
import { createServerLifecycle } from "../../server/server-lifecycle.ts";
import { createServerUpdater, RUN_LIMIT_MS } from "../../server/server-update.ts";
import type { UpdateCheck } from "../../server/update-check.ts";

/** A host whose real runner script writes the records: `crash` makes the run that the runner starts next kill the runner
 * itself after it wrote "running", so the running record is the runner's own and the run never finishes. */
export interface RunnerHost {
  /** The runner's state folder, as the server reads it: `status/` and `request/` are in it. */
  dir: string;
  request: string;
  install: "docker" | "npm";
  crash(): void;
  /** Runs the real runner once, with a hard time limit. */
  run(): void;
}

const admin = { kind: "session", sessionId: "s1", label: "Laptop", email: "owner@example.test" } as const;

/** A shell snippet for a stand-in tool: it kills the runner script that started it, once the runner wrote "running". */
export const killRunnerSnippet = (runner: string, state: string) => `
if grep -q state=running "${state}/status/last" 2>/dev/null; then
  p=$PPID
  while [ -n "$p" ] && [ "$p" != 1 ]; do
    if tr '\\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q "${runner}"; then kill -9 "$p"; exit 0; fi
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  done
fi
`;

/** An admin closes a run that the host still reports as running, from the records that the real runner wrote, with or
 * without a request of this server. The close needs the runner's idle answer to a probe, and an activity row written first. */
export async function verifyCloseOfCutOffRun(make: () => RunnerHost, asked: boolean): Promise<void> {
  const box = make();
  const data = mkdtempSync(join(tmpdir(), "seira-close-audit-"));
  try {
    const check: UpdateCheck = { current: "0.1.150", install: box.install, latest: "0.1.151", available: true, ...(box.install === "npm" ? { restart: true } : {}) };
    const updater = () =>
      createServerUpdater({
        dir: box.dir, dataDir: data, install: box.install, version: "0.1.150", check: async () => check, activeTurns: () => 0, probeWaitMs: 0,
        ...(box.install === "npm" ? { service: true } : {}), lifecycle: createServerLifecycle({ moving: () => false, updating: () => false }),
      });
    const id = "8d0c6a4e-0000-4000-8000-0000000000a1";
    box.run();
    const first = updater();
    if (asked) expect(await first.request(admin, { id })).toMatchObject({ status: 202 });
    else writeFileSync(box.request, `${id}\n`);
    box.crash();
    box.run();
    const lastFile = join(box.dir, "status", "last");
    const written = readFileSync(lastFile, "utf8");
    expect(written).toMatch(/^run=\d+\nstate=running\n/m);
    expect(written).toContain(`op=${id}`);
    const run = Number(/^run=(\d+)$/m.exec(written)![1]);
    // Only the age is edited: the report is the runner's own.
    const reportAt = Math.floor(Date.now() / 1000) - Math.ceil(RUN_LIMIT_MS.docker / 1000) - 600;
    writeFileSync(lastFile, written.replace(/^at=\d+$/m, `at=${reportAt}`));

    const late = updater();
    expect(late.handoff()).toBe(true);
    expect((await late.status()).run).toMatchObject({ outcome: "uncertain" });
    expect(await late.request(admin, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
    box.run();
    const probe = /^op=(.+)$/m.exec(readFileSync(join(box.dir, "status", "receipt"), "utf8"))![1]!;
    expect(readFileSync(join(box.dir, "status", "receipt"), "utf8")).toMatch(/state=idle\nkind=probe\n/);

    rmSync(join(data, "admin-activity"), { recursive: true, force: true });
    writeFileSync(join(data, "admin-activity"), "not a folder");
    expect(await late.request(admin, { resolve: true })).toMatchObject({ status: 500, body: { code: "unrecorded" } });
    expect(late.handoff()).toBe(true);
    expect(await late.updating()).toBe(true);
    rmSync(join(data, "admin-activity"));

    expect(await late.request(admin, { resolve: true })).toMatchObject({ status: 200 });
    await late.status();
    expect(late.handoff()).toBe(false);
    await flushAdminActivity(data);
    const rows = readAdminActivityRange(data, { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) });
    const closed = rows.filter((row) => row.action === "update.server-unconfirmed");
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({
      target: { id: asked ? id : `host-run-${run}-${reportAt}` }, actor: { label: "Laptop" },
      after: { outcome: "unconfirmed", ended: "owner", probe, idle: { at: expect.any(Number) } },
    });
    expect(rows.filter((row) => row.action === "update.server").map((row) => row.target?.id)).toEqual(asked ? [id] : []);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
}
