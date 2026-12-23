import { useEffect, useRef, useState } from "react";
import type { OwnerHandoffBlock, OwnerHandoffStatus } from "../../shared/owner-handoff";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { api } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { Layer } from "./Layer";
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

type Held = Extract<OwnerHandoffStatus, { key: true }>;
type Seen = OwnerHandoffStatus | "refused" | "missing" | "unread";
const statusOf = (cause: unknown) => (cause instanceof ApiError ? cause.status : 0);
const heldIn = (seen: Seen | null): Held | null => (seen !== null && typeof seen === "object" && seen.key ? seen : null);
/** These pass by themselves. */
const PASSING: ReadonlySet<string | undefined> = new Set<OwnerHandoffBlock>(["box_not_checked", "clearing_previous_owner"]);
const LOOK_AGAIN_MS = 10_000;
const ANSWER_MS = 30_000;
/** The question opens under the pointer, so a double click must not answer it. */
const ARM_MS = 600;

/** The one-click sign-in from a dashboard that has this server's key (docs/self-hosting.md), for the server's admins.
 * Without a key there is nothing to show; `sought` says so to a person whom the Settings search brought here. */
export function OwnerHandoffSettings({ sought = false }: { sought?: boolean }) {
  const [seen, setSeen] = useState<Seen | null>(null);
  const [busy, setBusy] = useState(false);
  /** The key that the person is asked about. */
  const [asking, setAsking] = useState<Held | null>(null);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<LocaleKey | null>(null);
  const [notice, setNotice] = useState<LocaleKey | null>(null);
  /** The browsers that the dashboard signed in, without this one. Asked for while it cannot sign in any more. */
  const [opened, setOpened] = useState<{ ids: string[]; thisToo: boolean }>({ ids: [], thisToo: false });
  /** A key was here since the page opened, so the section stays when it is removed. */
  const hadKey = useRef(false);
  /** Counts what this page asked for. An answer to an older question is not shown. */
  const asked = useRef(0);
  const alive = useRef(true);
  const control = useRef<HTMLButtonElement>(null);
  /** The button that was pressed goes away, so the focus moves once the switch can take it. */
  const focusNext = useRef(false);
  useEffect(() => {
    if (!focusNext.current || busy) return;
    focusNext.current = false;
    control.current?.focus();
  });
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    setArmed(false);
    if (!asking) return;
    const timer = window.setTimeout(() => setArmed(true), ARM_MS);
    return () => window.clearTimeout(timer);
  }, [asking]);

  const findOpened = async () => {
    const mine = asked.current;
    try {
      const { sessions, current } = await api(SESSIONS, { timeoutMs: ANSWER_MS }) as { sessions: Array<{ id: string; owner?: string }>; current?: string | null };
      if (!alive.current || mine !== asked.current) return;
      if (typeof current !== "string") { setNotice("ownerHandoff.checkDevices"); return; }
      const dashboards = sessions.filter(({ owner }) => owner);
      setOpened({ ids: dashboards.filter(({ id }) => id !== current).map(({ id }) => id), thisToo: dashboards.some(({ id }) => id === current) });
    } catch { if (alive.current && mine === asked.current) setNotice("ownerHandoff.checkDevices"); }
  };

  const show = async (next: Seen) => {
    setSeen(next);
    const held = heldIn(next);
    if (held) hadKey.current = true;
    if (held ? !held.ready && !PASSING.has(held.blocked) : typeof next === "object" && hadKey.current) await findOpened();
    else setOpened({ ids: [], thisToo: false });
  };
  /** Null when a newer question took over. */
  const read = async (): Promise<Seen | null> => {
    const mine = ++asked.current;
    let next: Seen;
    try { next = await api(PATH, { timeoutMs: ANSWER_MS }) as OwnerHandoffStatus; } catch (cause) {
      const code = statusOf(cause);
      next = code === 403 ? "refused" : code === 404 ? "missing" : "unread";
    }
    if (!alive.current || mine !== asked.current) return null;
    await show(next);
    return next;
  };
  useEffect(() => { void read(); }, []);

  const passing = !busy && PASSING.has(heldIn(seen)?.blocked);
  useEffect(() => {
    if (!passing) return;
    let timer: number | undefined, live = true;
    const next = () => { timer = window.setTimeout(() => void read().finally(() => { if (live) next(); }), LOOK_AGAIN_MS); };
    next();
    return () => { live = false; window.clearTimeout(timer); };
  }, [passing]);

  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try { await work(); } finally { if (alive.current) setBusy(false); }
  };

  const turn = (on: boolean, accepted?: Held) => act(async () => {
    asked.current += 1;
    focusNext.current = true;
    try {
      const body = { on, ...(accepted ? { acceptBotsOutsideBox: true, forKey: accepted.keyId } : {}) };
      const next = await api(PATH, { method: "POST", body: JSON.stringify(body), timeoutMs: ANSWER_MS }) as OwnerHandoffStatus;
      if (!alive.current) return;
      setAsking(null);
      await show(next);
    } catch (cause) {
      const code = statusOf(cause), now = heldIn(await read());
      if (!alive.current) return;
      setAsking(null);
      // The change can be made and only its answer lost.
      const done = now !== null && (!on ? now.blocked === "off" : accepted ? now.ready && now.keyId === accepted.keyId : now.blocked !== "off");
      if (!done) setError(on && code === 403 ? "ownerHandoff.ownerOnly" : accepted && code === 409 ? "ownerHandoff.keyChanged" : "ownerHandoff.failed");
    }
  });

  const signOut = () => act(async () => {
    const left: string[] = [];
    for (const id of opened.ids) {
      // 404: that sign-in has ended by itself in the meantime.
      await api(`${SESSIONS}/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: ANSWER_MS }).catch((cause: unknown) => { if (statusOf(cause) !== 404) left.push(id); });
    }
    if (!alive.current) return;
    setOpened({ ...opened, ids: left });
    if (left.length) setError("ownerHandoff.signOutFailed");
    else { setNotice("ownerHandoff.signedOut"); focusNext.current = true; }
  });

  if (seen === null) return null;
  const held = heldIn(seen);
  if (!held && seen !== "unread" && !sought && !hadKey.current) return null;
  const guide = <LearnMore href={OWNER_HANDOFF_GUIDE_URL} />;
  const row = () => {
    if (seen === "unread") {
      return (
        <SettingRow title={t("ownerHandoff.unread")}>
          <button type="button" disabled={busy} onClick={() => void act(async () => { await read(); })} className="ui-button">{t("common.tryAgain")}</button>
        </SettingRow>
      );
    }
    if (seen === "refused") return <SettingsEmptyRow>{t("ownerHandoff.adminOnly")}</SettingsEmptyRow>;
    if (seen === "missing") return <SettingsEmptyRow>{t("ownerHandoff.missing")}</SettingsEmptyRow>;
    if (!held) return <SettingRow title={t("ownerHandoff.noKey")} subtitle={<>{t("ownerHandoff.noKeyLine")}{" "}{guide}</>}>{null}</SettingRow>;
    const { blocked, ready } = held;
    return (
      <SettingRow title={t("ownerHandoff.row")}
        subtitle={ready ? <><StatusDot tone="success" />{t("ownerHandoff.ready")}</>
          // A newer server can send a reason that this page does not know.
          : <>{t(blocked && Object.hasOwn(BLOCKED, blocked) ? BLOCKED[blocked] : "ownerHandoff.blocked.other")}{" "}{guide}</>}
        message={<><span className="break-words">{t("ownerHandoff.who", { owner: held.owner, address: held.address })}</span>{ready && held.everyBotBoxed === false && <><br />{t("ownerHandoff.riskAccepted")}</>}</>}>
        {blocked === "bots_outside_box"
          ? <button ref={control} type="button" disabled={busy} onClick={() => { setAsking(held); setError(null); }} className="ui-button">{t("ownerHandoff.turnOnAnyway")}</button>
          : ready || blocked === "off"
            ? <Switch ref={control} checked={ready} disabled={busy} aria-label={t("ownerHandoff.row")} onClick={() => void turn(!ready)} />
            : null}
      </SettingRow>
    );
  };
  return (
    <SettingsGroup label={t("ownerHandoff.title")} block="dashboard" description={t("ownerHandoff.description")}>
      <SettingsRows>
        {row()}
        {opened.ids.length > 0 && (
          <SettingRow title={t("ownerHandoff.stillIn", { count: opened.ids.length })} subtitle={opened.thisToo ? t("ownerHandoff.thisToo") : undefined}>
            <button type="button" disabled={busy} onClick={() => void signOut()} className="ui-button">{t("ownerHandoff.signOut")}</button>
          </SettingRow>
        )}
        {opened.ids.length === 0 && opened.thisToo && <SettingsEmptyRow>{t("ownerHandoff.thisToo")}</SettingsEmptyRow>}
        {error && <SettingsEmptyRow><span role="alert" className="text-danger">{t(error)}</span></SettingsEmptyRow>}
        {notice && <SettingsEmptyRow><span role="status">{t(notice)}</span></SettingsEmptyRow>}
      </SettingsRows>
      {asking && <Layer modal><ConfirmDialog open title={t("ownerHandoff.ask")} pending={busy} confirmDisabled={!armed} returnFocusRef={control}
        body={<><p>{t("ownerHandoff.risk")}</p><p className="mt-2 break-words">{t("ownerHandoff.who", { owner: asking.owner, address: asking.address })}</p></>}
        confirmLabel={t("ownerHandoff.accept")} onCancel={() => { if (armed && !busy) setAsking(null); }} onConfirm={() => { if (armed) void turn(true, asking); }} /></Layer>}
    </SettingsGroup>
  );
}
