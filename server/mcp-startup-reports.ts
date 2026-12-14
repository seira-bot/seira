import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

export const MCP_FAILURE_ENV = "SEIRA_REMOTE_MCP_FAILURE";

export function reportMcpFailure(path: string | undefined): boolean {
  if (!path || !isAbsolute(path) || !/^seira-mcp-[a-zA-Z0-9]{6}$/.test(basename(dirname(path)))
    || !/^failed-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(basename(path))) return false;
  try {
    if (!lstatSync(dirname(path)).isDirectory()) return false;
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    try {
      const marker = lstatSync(path);
      return marker.isFile() && marker.size === 0;
    } catch { return false; }
  }
}

// The proxy can only signal a failure. The host supplies the server name and never reads child data.
export function mcpStartupReports(profile: string | undefined) {
  let directory: string | undefined;
  const markers = new Map<string, string>();
  const reported = new Set<string>();

  function marker(name: string) {
    if (!profile || !isAbsolute(profile)) return;
    try {
      directory ??= mkdtempSync(join(profile, "seira-mcp-"));
      const path = join(directory, `failed-${randomUUID()}`);
      markers.set(path, name);
      return { name: MCP_FAILURE_ENV, value: path };
    } catch { return; }
  }

  function collect(): string[] {
    if (!directory) return [];
    try { if (!lstatSync(directory).isDirectory()) return []; } catch { return []; }
    const names = new Set<string>();
    for (const [path, name] of markers) {
      if (!existsSync(path)) continue;
      try {
        unlinkSync(path);
        if (!reported.has(name)) names.add(name);
        reported.add(name);
      } catch {}
    }
    return [...names];
  }

  function close() {
    if (!directory) return;
    collect();
    try { rmdirSync(directory); } catch {}
    directory = undefined;
    markers.clear();
    reported.clear();
  }

  return { marker, collect, close };
}
