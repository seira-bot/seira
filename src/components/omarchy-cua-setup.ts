/**
 * Omarchy ships cua-driver-bin and cua-hyprland-plugin but turns neither on; Hyprland loads the plugin from
 * hyprland.lua (Lua configuration) or hyprland.conf (legacy). pacman reads its confirmation from the terminal,
 * not from the heredoc. A second run appends nothing.
 */
export const CUA_PLUGIN_PATH = "/usr/lib/cua/hyprland/cua-hyprland-plugin.so";
export const OMARCHY_DOCS_URL =
  "https://github.com/seira-bot/seira/blob/main/docs/linux-desktop.md#omarchy-hyprland-experimental";

export const OMARCHY_CUA_SETUP = [
  "bash <<'SEIRA_CUA_SETUP'",
  "set -e",
  "if ! pacman -Si cua-hyprland-plugin >/dev/null 2>&1; then",
  `  echo "No repository here has cua-hyprland-plugin. Omarchy ships it on its edge channel: ${OMARCHY_DOCS_URL}"`,
  "  exit 1",
  "fi",
  "sudo pacman -S --needed cua-driver-bin cua-hyprland-plugin </dev/tty",
  'conf="$HOME/.config/hypr"',
  `so="${CUA_PLUGIN_PATH}"`,
  'if [ -f "$conf/hyprland.lua" ]; then',
  `  grep -qF "$so" "$conf/hyprland.lua" || printf '\\n-- Seira: Cua plugin for This computer\\nhl.plugin.load("%s")\\nhl.config({ plugin = { cua = { enabled = true } } })\\n' "$so" >>"$conf/hyprland.lua"`,
  "else",
  `  grep -qF "$so" "$conf/hyprland.conf" 2>/dev/null || printf '\\n# Seira: Cua plugin for This computer\\nplugin = %s\\nplugin:cua:enabled = true\\n' "$so" >>"$conf/hyprland.conf"`,
  "fi",
  "hyprctl reload",
  "sleep 1",
  "hyprctl -j cua:status",
  'echo "Done. Go back to Seira and choose Try again."',
  "SEIRA_CUA_SETUP",
].join("\n");
