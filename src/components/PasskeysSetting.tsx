import { useCallback, useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { addPasskey, listPasskeys, passkeysWorkHere, removePasskey, type PasskeyList } from "@/lib/passkeys";
import { readSessionState } from "../lib/session";
import { SettingRow } from "./SettingsPrimitives";

const date = (at: number) => new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Settings → Bots → About you: the signed-in person's passkeys on this server. Only for a person who signed in with an
 * email, on a server that offers passkeys. */
export function PasskeysSetting() {
  const [list, setList] = useState<PasskeyList | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const answer = await listPasskeys();
    if (answer.ok) setList(answer.value);
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const [session, environment] = await Promise.all([
        readSessionState(),
        fetch("/.well-known/seira/environment").then((r) => (r.ok ? r.json() : null)).catch(() => null) as Promise<{ capabilities?: { passkeySignIn?: unknown } } | null>,
      ]);
      if (!active || session.kind !== "session" || !session.email || environment?.capabilities?.passkeySignIn !== true) return;
      const answer = await listPasskeys();
      if (active && answer.ok) setList(answer.value);
    })();
    return () => { active = false; };
  }, []);

  if (!list) return null;

  const reason = list.canAdd && passkeysWorkHere() ? null : list.reason ?? "notHere";

  async function add() {
    setBusy(true);
    setError(null);
    const result = await addPasskey();
    setBusy(false);
    if (result.ok) await load();
    else if (!result.cancelled) setError(result.error);
  }

  async function remove(id: string, name: string) {
    const message = t("settings.passkeys.confirm", { name });
    if (!(window.ogb?.confirm ? await window.ogb.confirm(message) : window.confirm(message))) return;
    setError(null);
    const result = await removePasskey(id);
    if (result.ok) await load();
    else setError(result.error);
  }

  return <>
    <SettingRow title={t("settings.passkeys.title")} subtitle={list.passkeys.length === 0 ? t("settings.passkeys.empty") : undefined}
      message={reason ? t(`serverError.passkey.${reason}`) : error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
      <button type="button" disabled={busy || reason !== null} onClick={() => void add()}
        className="h-7 rounded-lg bg-ink/[0.06] px-3 text-[13px] text-ink disabled:opacity-40">{t("passkey.add")}</button>
    </SettingRow>
    {reason && error ? <div role="alert" className="px-4 pb-3 text-[12px] text-danger">{error}</div> : null}
    {list.passkeys.map((row) => (
      <SettingRow key={row.id} title={row.name}
        subtitle={<>
          <div>{t("settings.passkeys.host", { host: row.host })}</div>
          <div>{t("settings.passkeys.added", { date: date(row.createdAt) })} · {row.lastUsedAt === null ? t("settings.passkeys.neverUsed") : t("settings.passkeys.lastUsed", { date: date(row.lastUsedAt) })} · {t(row.synced ? "settings.passkeys.synced" : "settings.passkeys.deviceOnly")}</div>
        </>}>
        <button type="button" onClick={() => void remove(row.id, row.name)} className="h-7 rounded-lg px-3 text-[13px] text-danger">{t("settings.passkeys.remove")}</button>
      </SettingRow>
    ))}
  </>;
}
