// Which of two servers may run after a clone is in the data folder's clone-move.json. Another state of that record, put
// back from a copy, could let both run: a copy goes back only when its record is the one the server has now.
import type { ContainerSpec, Mount } from "./docker.ts";

export const CLONED_SINCE = "this server took part in a move to or from another server since then, and going back would let both servers work";

/** The live data is at /to and the copy at /from. Exits 3 when the copy may not go back; anything but 0 and 3 is no answer.
 * 1000000000 is the `format` a held folder has in its marker (server/data-format.ts, HELD_FORMAT). */
export const SAME_CLONE_RECORD = `live=/to/.seira copy=/from/.seira
[ -e "$live" ] || [ -L "$live" ] || exit 0
[ -d "$live" ] && [ ! -L "$live" ] || exit 3
if [ ! -e "$live/clone-move.json" ] && [ ! -L "$live/clone-move.json" ]; then
  marker=$live/data-format.json
  [ -e "$marker" ] || [ -L "$marker" ] || exit 0
  [ -f "$marker" ] && [ ! -L "$marker" ] || exit 3
  grep -q 1000000000 "$marker"
  case $? in 0) exit 3 ;; 1) exit 0 ;; *) exit 4 ;; esac
fi
[ ! -L "$copy" ] || exit 3
for folder in "$live" "$copy"; do [ -f "$folder/clone-move.json" ] && [ ! -L "$folder/clone-move.json" ] || exit 3; done
cmp -s "$live/clone-move.json" "$copy/clone-move.json"
case $? in 0) exit 0 ;; 1) exit 3 ;; *) exit 4 ;; esac`;

export async function sameCloneRecord(
  run: (mounts: Mount[], command: string[], caps: NonNullable<ContainerSpec["HostConfig"]["CapAdd"]>) => Promise<{ code: number; output: string }>,
  live: Mount, copy: Mount,
): Promise<boolean> {
  const compared = await run([{ ...copy, Target: "/from", ReadOnly: true }, { ...live, Target: "/to", ReadOnly: true }], ["sh", "-c", SAME_CLONE_RECORD], ["DAC_READ_SEARCH"]);
  if (compared.code === 0 || compared.code === 3) return compared.code === 0;
  throw new Error(`comparing the data with its copy failed (exit ${compared.code})`);
}
