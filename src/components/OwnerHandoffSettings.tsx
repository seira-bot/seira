import { useEffect, useRef, useState } from "react";
import type { OwnerHandoffBlock, OwnerHandoffStatus } from "../../shared/owner-handoff";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { api } from "@/state/store";
import { LearnMore, SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows, StatusDot, Switch } from "./SettingsPrimitives";

const PATH = "/api/owner-handoff";
const SESSIONS = "/api/auth/sessions";
export const OWNER_HANDOFF_GUIDE_URL = "https://github.com/seira-bot/seira/blob/main/docs/self-hosting.md#open-this-server-from-a-dashboard";

const BLOCKED: Record<OwnerHandoffBlock, LocaleKey> = {
  off: "ownerHandoff.blocked.off",
  box_not_checked: "ownerHandoff.blocked.boxNotChecked",
  bots_outside_box: "ownerHandoff.blocked.botsOutsideBox",
  new_key_needed: "ownerHandoff.blocked.newKeyNeeded",
  owner_changed: "ownerHandoff.blocked.ownerChanged",
  clearing_previous_owner: "ownerHandoff.blocked.clearing",
  sign_in_list_fixed: "ownerHandoff.blocked.signInListFixed",
};

type Seen = OwnerHandoffStatus | "refused" | "missing" | "unread";
const statusOf = (cause: unknown) => (cause instanceof ApiError ? cause.status : 0);

/** The one-click sign-in from a dashboard that has this server's key (docs/self-hosting.md), for the server's admins.
 * Without a key there is nothing to show; `sought` says so to a person whom the Settings search brought here. */
export function OwnerHandoffSettings({ sought = false }: { sought?: boolean }) {
  const [seen, setSeen] = useState<Seen | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<LocaleKey | null>(null);
  const [notice, setNotice] = useState<LocaleKey | null>(null);
  /** The browsers that the dashboard signed in, without this one. Asked for once it is turned off. */
  const [opened, setOpened] = useState<string[]>([]);
  const alive = useRef(true);
  const accept = useRef<HTMLButtonElement>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const read = async () => {
    let next: Seen;
    try { next = await api(PATH) as OwnerHandoffStatus; } catch (cause) {
      const code = statusOf(cause);
      next = code === 403 ? "refused" : code === 404 ? "missing" : "unread";
    }
    if (alive.current) setSeen(next);
  };
  useEffect(() => { void read(); }, []);

  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try { await work(); } finally { if (alive.current) setBusy(false); }
  };

  const findOpened = async () => {
    const { sessions, current } = await api(SESSIONS) as { sessions: Array<{ id: string; owner?: string }>; current?: string | null };
    if (alive.current) setOpened(sessions.filter(({ id, owner }) => owner && id !== current).map(({ id }) => id));
  };

  const turn = (on: boolean, acceptBotsOutsideBox = false) => act(async () => {
    setOpened([]);
    try {
      const next = await api(PATH, { method: "POST", body: JSON.stringify({ on, ...(acceptBotsOutsideBox ? { acceptBotsOutsideBox } : {}) }) }) as OwnerHandoffStatus;
      if (!alive.current) return;
      setSeen(next);
      setAsking(false);
      if (!on) await findOpened().catch(() => { if (alive.current) setNotice("ownerHandoff.checkDevices"); });
    } catch (cause) {
      const code = statusOf(cause);
      await read();
      if (!alive.current) return;
      setAsking(false);
      setError(on && code === 403 ? "ownerHandoff.ownerOnly" : "ownerHandoff.failed");
    }
  });

  const signOut = () => act(async () => {
    const left: string[] = [];
    for (const id of opened) {
      // 404: that sign-in has ended by itself in the meantime.
      await api(`${SESSIONS}/${encodeURIComponent(id)}`, { method: "DELETE" }).catch((cause: unknown) => { if (statusOf(cause) !== 404) left.push(id); });
    }
    if (!alive.current) return;
    setOpened(left);
    if (left.length) setError("ownerHandoff.signOutFailed"); else setNotice("ownerHandoff.signedOut");
  });

  if (seen === null) return null;
  const none = seen === "missing" || seen === "refused" || (typeof seen === "object" && !seen.key);
  if (none && !sought) return null;
  const guide = <LearnMore href={OWNER_HANDOFF_GUIDE_URL} />;
  const row = () => {
    if (seen === "unread") {
      return (
        <SettingRow title={t("ownerHandoff.unread")}>
          <button type="button" disabled={busy} onClick={() => void act(read)} className="ui-button">{t("common.tryAgain")}</button>
        </SettingRow>
      );
    }
    if (seen === "refused") return <SettingsEmptyRow>{t("ownerHandoff.adminOnly")}</SettingsEmptyRow>;
    if (seen === "missing" || !seen.key) return <SettingRow title={t("ownerHandoff.noKey")} subtitle={<>{t("ownerHandoff.noKeyLine")}{" "}{guide}</>}>{null}</SettingRow>;
    const { blocked, ready } = seen;
    const line = ready
      ? <><StatusDot tone="success" /><span className="break-words">{t("ownerHandoff.ready", { owner: seen.owner, address: seen.address })}</span></>
      // A newer server can send a reason that this page does not know.
      : <>{t(blocked && Object.hasOwn(BLOCKED, blocked) ? BLOCKED[blocked] : "ownerHandoff.blocked.other")}{" "}{guide}</>;
    const risk = blocked === "bots_outside_box";
    return (
      <SettingRow title={t("ownerHandoff.row")} subtitle={line}
        message={asking && risk ? t("ownerHandoff.risk") : ready && !seen.everyBotBoxed ? t("ownerHandoff.riskAccepted") : undefined}>
        {risk
          ? asking
            ? <>
              <button type="button" disabled={busy} data-danger="" onClick={() => void turn(true, true)} className="ui-button">{t("ownerHandoff.accept")}</button>
              <button key="cancel" type="button" autoFocus disabled={busy} onClick={() => { setAsking(false); requestAnimationFrame(() => accept.current?.focus()); }} className="ui-button">{t("common.cancel")}</button>
            </>
            : <button key="ask" ref={accept} type="button" disabled={busy} onClick={() => { setAsking(true); setError(null); }} className="ui-button">{t("ownerHandoff.turnOnAnyway")}</button>
          : ready || blocked === "off"
            ? <Switch checked={ready} disabled={busy} aria-label={t("ownerHandoff.row")} onClick={() => void turn(!ready)} />
            : null}
      </SettingRow>
    );
  };
  return (
    <SettingsGroup label={t("ownerHandoff.title")} block="dashboard" description={t("ownerHandoff.description")}>
      <SettingsRows>
        {row()}
        {opened.length > 0 && (
          <SettingRow title={t("ownerHandoff.stillIn", { count: opened.length })}>
            <button type="button" disabled={busy} onClick={() => void signOut()} className="ui-button">{t("ownerHandoff.signOut")}</button>
          </SettingRow>
        )}
        {error && <SettingsEmptyRow><span role="alert" className="text-danger">{t(error)}</span></SettingsEmptyRow>}
        {notice && <SettingsEmptyRow><span role="status">{t(notice)}</span></SettingsEmptyRow>}
      </SettingsRows>
    </SettingsGroup>
  );
}
