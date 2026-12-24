import { readFileSync } from "node:fs";

/** Whether `pid` still runs. A Linux process that has exited but waits to be collected (an orphan's new parent may take
 * a moment) still answers kill(pid, 0), and counts as stopped here. */
export function runningProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
  } catch {
    return false;
  }
}
