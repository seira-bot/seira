import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { claudeUserMcpEnabled, claudeUserSkillsEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { Switch } from "./SettingsPrimitives";

type Feature = "claudeUserMcp" | "claudeUserSkills";

function ClaudeConfigSwitch({ feature, enabled, prefix }: { feature: Feature; enabled: boolean; prefix: "mcp.claude" | "mcp.claudeSkills" }) {
  const { dispatch } = useStore();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const toggle = async () => {
    if (saving) return;
    setSaving(true);
    setFailed(false);
    try {
      const config: ConfigStatus = await api("/api/config", {
        method: "PATCH",
        body: JSON.stringify({ features: { [feature]: !enabled } }),
      });
      dispatch({ type: "configStatus", config });
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex items-start justify-between gap-4 border-t border-hairline/40 py-3.5">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-ink">{t(`${prefix}.title` as LocaleKey)}</div>
        <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t(`${prefix}.desc` as LocaleKey)}</p>
        {failed && <p role="alert" className="mt-1 text-[12px] text-danger">{t("mcp.claude.error")}</p>}
      </div>
      <Switch
        checked={enabled}
        aria-label={t(`${prefix}.aria` as LocaleKey)}
        disabled={saving}
        onClick={() => void toggle()}
        className="mt-0.5 shrink-0 disabled:cursor-wait disabled:opacity-50"
      />
    </div>
  );
}

/** What else a Claude bot's turn leaves out, each with where it is decided and what to use in its place. */
const CLOSED_PARTS = [
  { key: "approvals", origin: "seira" },
  { key: "background", origin: "seira" },
  { key: "memory", origin: "seira" },
  { key: "commands", origin: "cli" },
] as const;

/** How Claude bots run here: the two parts of this machine's own Claude Code setup a person may let in, and the rest that stays closed. */
export function ClaudeCodeSwitches() {
  const { state } = useStore();
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby="claude-how-title" className="mt-4 rounded-2xl border border-hairline/50 bg-card px-4 pt-4 sm:px-5">
      <h3 id="claude-how-title" className="text-[14px] font-medium text-ink">{t("mcp.claudeHow.title")}</h3>
      <p className="mt-1 pb-3 text-[12px] leading-relaxed text-ink-secondary">{t("mcp.claudeHow.desc")}</p>
      <ClaudeConfigSwitch feature="claudeUserMcp" enabled={claudeUserMcpEnabled(state.config)} prefix="mcp.claude" />
      <ClaudeConfigSwitch feature="claudeUserSkills" enabled={claudeUserSkillsEnabled(state.config)} prefix="mcp.claudeSkills" />
      <div className="border-t border-hairline/40 py-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls="claude-how-rest"
          onClick={() => setOpen((was) => !was)}
          className="-mx-2 flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-[13px] text-ink-secondary hover:bg-ink/[0.06] active:bg-ink/[0.08]"
        >
          <ChevronDown size={14} aria-hidden="true" className={open ? "rotate-180" : undefined} />
          {t(open ? "mcp.claudeHow.hide" : "mcp.claudeHow.show")}
        </button>
        {open && (
          <ul id="claude-how-rest" className="pb-2">
            {CLOSED_PARTS.map((part) => (
              <li key={part.key} className="border-t border-hairline/40 py-3 first:border-t-0">
                <div className="flex items-start justify-between gap-3">
                  <div className="text-[13px] font-medium text-ink">{t(`mcp.claudeHow.${part.key}.title` as LocaleKey)}</div>
                  <span className="shrink-0 rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink-secondary">
                    {t(part.origin === "seira" ? "mcp.claudeHow.fromSeira" : "mcp.claudeHow.fromCli")}
                  </span>
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t(`mcp.claudeHow.${part.key}.desc` as LocaleKey)}</p>
              </li>
            ))}
            <li className="border-t border-hairline/40 py-3 text-[12px] leading-relaxed text-ink-tertiary">{t("mcp.claudeHow.guests")}</li>
          </ul>
        )}
      </div>
    </section>
  );
}
