/** Wire message from the desktop app's main process; electron/utility-stop.mjs sends it. */
export const SHUTDOWN_MESSAGE_TYPE = "seira:shutdown";

export function isShutdownMessage(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as { type?: unknown }).type === SHUTDOWN_MESSAGE_TYPE;
}

/** Windows has no signal for the server, so the app asks over the parent port for what SIGTERM does elsewhere. */
export function onShutdownMessage(
  port: { on(event: "message", listener: (event: { data?: unknown }) => void): void } | undefined,
  shutdown: () => void,
): void {
  port?.on("message", (event) => {
    if (isShutdownMessage(event?.data)) shutdown();
  });
}
