const MODES = ["packaged", "development", "remote"];

/** Whether one service has started and can take a request. Nothing is ready until `ready(port)` follows its own start. */
export function createServiceReadiness() {
  let phase = "idle";
  let port = null;
  return {
    starting() {
      if (phase === "stopped") return;
      phase = "starting";
      port = null;
    },
    ready(listening) {
      if (phase === "stopped" || !Number.isInteger(listening) || listening < 1 || listening > 65_535) return false;
      phase = "ready";
      port = listening;
      return true;
    },
    failed() {
      if (phase === "stopped") return;
      phase = "failed";
      port = null;
    },
    stopped() {
      phase = "stopped";
      port = null;
    },
    current: () => ({ phase, ready: phase === "ready", port }),
  };
}

/**
 * One readiness source for each launch mode. Only the source of the selected mode answers; the others stay unread.
 * `ownerCapable()` is false in development, where the server runs outside this process and gets no owner capability.
 */
export function createLaunchReadiness() {
  const sources = Object.fromEntries(MODES.map((mode) => [mode, createServiceReadiness()]));
  let mode = null;
  const active = () => (mode === null ? null : sources[mode]);
  const isReady = () => active()?.current().ready === true;
  return {
    use(next) {
      if (!MODES.includes(next)) throw new Error(`Unknown launch mode: ${next}`);
      mode = next;
    },
    mode: () => mode,
    starting: () => active()?.starting(),
    ready: (port) => active()?.ready(port) ?? false,
    failed: () => active()?.failed(),
    stopped: () => { for (const source of Object.values(sources)) source.stopped(); },
    isReady,
    port: () => active()?.current().port ?? null,
    ownerCapable: () => isReady() && mode !== "development",
  };
}
