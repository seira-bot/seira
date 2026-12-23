import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("log lines are kept for at most 14 days: the limit plus the time one journal file covers", () => {
  const conf = readFileSync(new URL("../deploy/journald.conf", import.meta.url), "utf8");
  const days = (key: string) => Number(new RegExp(`^${key}=(\\d+)day$`, "mu").exec(conf)?.[1]);
  assert.ok(days("MaxFileSec") > 0);
  assert.ok(days("MaxRetentionSec") + days("MaxFileSec") <= 14);
  assert.match(conf, /^ForwardToSyslog=no$/mu);
});
