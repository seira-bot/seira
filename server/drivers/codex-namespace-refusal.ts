// bubblewrap 0.8 and Codex's Linux sandbox helper print these when the host refuses a nested user namespace.
const NAMESPACE_REFUSED = [
  /bwrap: No permissions to create new namespace/i,
  /bwrap: Creating new namespace failed/i,
  /bwrap: setting up uid map: Permission denied/i,
  /bwrap: loopback: Failed RTM_NEWADDR/i,
  /unshare(?: failed)?: Operation not permitted/i,
];

export const CODEX_NAMESPACE_REFUSED_NOTE =
  "Seira note: this host refused a nested user namespace, so Codex could not start its own command sandbox inside Seira's sandbox. " +
  "File edits still work. No protection was weakened. Run the command in a Seira Claude bot, or ask the owner of this computer to allow user namespaces for the sandbox.";

/**
 * The command output with Seira's diagnostic added when it shows a nested-namespace refusal; otherwise unchanged.
 * The note goes first, so the output preview cut cannot remove it. The output is never scanned for trailing space.
 */
export function withNamespaceRefusalNote(output: unknown, exitCode: unknown): unknown {
  if (typeof output !== "string" || typeof exitCode !== "number" || exitCode === 0) return output;
  if (!NAMESPACE_REFUSED.some((shape) => shape.test(output))) return output;
  return `${CODEX_NAMESPACE_REFUSED_NOTE}\n\n${output}`;
}
