import { execFile } from "node:child_process";

function launch(executable, args, options, run = execFile) {
  return new Promise((resolve) => {
    let child;
    try {
      child = run(executable, args, options);
    } catch {
      resolve(false);
      return;
    }

    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (ok) child.unref?.();
      resolve(ok);
    };
    child.once("spawn", () => finish(true));
    child.once("error", () => finish(false));
  });
}

export const LINUX_TERMINALS = Object.freeze(["x-terminal-emulator", "gnome-terminal", "konsole", "xdg-terminal-exec", "alacritty", "ghostty", "kitty", "foot", "xterm"]);

/** Installer text is deliberately not accepted, so renderer-controlled input never becomes a process argument. */
export async function openBlankTerminal(platform = process.platform, run = execFile) {
  if (process.mas) return false;
  if (platform === "darwin") {
    return launch(
      "osascript",
      ["-e", 'tell application "Terminal" to activate'],
      undefined,
      run,
    );
  }
  if (platform === "win32") {
    // Launched directly from the windowless app, PowerShell gets piped stdio and no visible window;
    // a hidden PowerShell hands the real one to Start-Process, which gets its own console.
    return launch(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "Start-Process powershell.exe"],
      { windowsHide: true },
      run,
    );
  }
  if (platform === "linux") {
    // xdg-terminal-exec and the terminals after it: Omarchy and other Hyprland setups, which ship none of the first three.
    for (const terminal of LINUX_TERMINALS) {
      if (await launch(terminal, [], undefined, run)) return true;
    }
  }
  return false;
}
