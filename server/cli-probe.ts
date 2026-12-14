import { PROVIDER_CREDENTIAL_ENV, stripEnvNames, stripWorkspaceCredentialEnv } from "./config.ts";
import { clientInstall } from "./contracts.ts";
import type { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { AntigravitySetupError, resolveAntigravityRuntime, usesAntigravityCli } from "./drivers/antigravity-runtime.ts";
import { notThisCli } from "./drivers/acp/version-probe.ts";
import { augmentedPath } from "./env-path.ts";
import { describeSpawnFailure, execCli } from "./procs.ts";

export async function testCliBinary(
  cli: string,
  driver: (typeof BUILT_IN_DRIVERS)[number] | undefined,
): Promise<{ ok: boolean; version?: string; message?: string; install?: (typeof BUILT_IN_DRIVERS)[number]["install"] }> {
  const env = cliProbeEnvironment();
  const native = driver?.driverKind === "antigravityAgent" && usesAntigravityCli(cli);
  let executable = cli;
  if (native) {
    try {
      executable = (await resolveAntigravityRuntime(cli, env)).executablePath;
    } catch (error) {
      if (error instanceof AntigravitySetupError) return { ok: false, message: error.message };
      throw error;
    }
  }
  return new Promise((resolve) => {
    execCli(
      executable,
      native ? ["acp", "--help"] : ["--version"],
      {
        timeout: 10_000,
        // SIGKILL, not SIGTERM: a child that traps TERM would never fire the callback and would pin the HTTP socket.
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 64,
        env,
      },
      (err, stdout) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          // Node's err.code is an errno string only for spawn failures; a non-zero exit gives the status, a timeout null with killed.
          const exceededBuffer = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          const spawnFailure = typeof e.code === "string" && !exceededBuffer ? describeSpawnFailure(e, cli) : undefined;
          const message = exceededBuffer
            ? "CLI test produced more than 64 KiB of output"
            : spawnFailure
              ? spawnFailure.message
              : e.killed
              ? "CLI test timed out after 10s"
              : `CLI exited with error ${String(e.code)}: ${(stderrOf(err) || "").slice(0, 200) || err.message.split("\n")[0]}`;
          resolve({ ok: false, message, ...(driver?.install && spawnFailure?.setup ? { install: clientInstall(driver.install) } : {}) });
          return;
        }
        if (native) return resolve({ ok: true });
        const version = stdout.trim().split("\n")[0];
        // An install command pasted as the path runs curl, which answers --version too: that is not this engine.
        const expected = driver?.metadata.cliVersion;
        if (expected && !expected.test(version)) return resolve({ ok: false, message: notThisCli(cli, driver.metadata.displayName) });
        resolve({ ok: true, version });
      },
    );
  });
}

/** Only PATH: never hand inherited credentials to an arbitrary wrapper selected through Settings. */
export function cliProbeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath() };
  stripWorkspaceCredentialEnv(env);
  stripEnvNames(env, PROVIDER_CREDENTIAL_ENV);
  return env;
}

function stderrOf(err: unknown): string {
  const s = (err as { stderr?: unknown }).stderr;
  return typeof s === "string" ? s : Buffer.isBuffer(s) ? s.toString("utf8") : "";
}
