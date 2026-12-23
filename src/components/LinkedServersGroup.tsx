import { Fragment, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Check, Copy } from "lucide-react";
import { ApiError } from "@/state/api";
import { api, useStore } from "@/state/store";
import { formatTime } from "@/lib/clock-time";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { Select } from "./Select";
import { SETTINGS_INPUT, SettingRow, SettingsEmptyRow, SettingsField, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { SettingsSkeletonRows } from "./settings/SettingsStates";

const BASE = "/api/linked-servers";
const CAPS = ["ask", "edits", "auto"] as const;
type Cap = typeof CAPS[number];

export interface ServerLink {
  id: string;
  kind: "seira";
  name: string;
  state: "online" | "offline" | "ended";
  /** This server's bots that the other server can reach. */
  exposed: string[];
  cap: Cap;
}

/** The servers in an answer. Throws when one is not whole: a missing list of bots must never read as "reaches no bot". */
export function serverLinks(answer: unknown): ServerLink[] {
  const servers = (answer as { servers?: Array<{ kind?: unknown }> } | null)?.servers ?? [];
  return servers.filter((one) => one.kind === "seira").map(serverLink);
}
function serverLink(value: unknown): ServerLink {
  const link = value as Partial<ServerLink> | null | undefined;
  if (typeof link?.id !== "string" || typeof link.name !== "string" || !Array.isArray(link.exposed) || !CAPS.some((cap) => cap === link.cap)) throw new Error("not a linked server");
  return link as ServerLink;
}

/** Whether the server can make an invite through Seira Relay now. A server of an older version does not say so. */
export const relayOffered = (answer: unknown): boolean => (answer as { relay?: unknown } | null)?.relay === true;

/** It lives only in this state: closing the card or leaving the page drops it. */
interface Invite { invite: string; expiresAt: number }
type Way = "address" | "relay";
type Panel = "invite" | "join" | { edit: string } | { remove: string } | null;
type Patch = { exposed?: string[]; cap?: Cap };

const failure = (cause: unknown) => (cause instanceof ApiError && cause.status < 500 ? cause.message : t("linkedAgents.failed"));

function InviteCard({ made, onDone }: { made: Invite; onDone: () => void }) {
  const { state, copy } = useCopyFeedback(made.invite);
  return (
    <div data-linked-server-invite="" className="flex flex-col gap-2 px-4 py-3">
      <p role="status" className="text-[13px] font-medium leading-[18px] text-ink">{t("linkedServers.inviteTitle")}</p>
      <p className="text-[12px] leading-4 text-ink-secondary">{t("linkedServers.inviteOnce", { time: formatTime(made.expiresAt) })}</p>
      <span className="flex min-w-0 items-center gap-2">
        <code className="min-w-0 select-all break-all font-mono text-[12px] leading-4 text-ink">{made.invite}</code>
        <button type="button" onClick={copy} aria-label={state === "failed" ? t("common.copyFailed") : t("linkedServers.copyInvite")}
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ink-secondary hover:bg-menu-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus">
          {state === "copied" ? <Check size={12} className="text-success" /> : <Copy size={12} />}
        </button>
      </span>
      <div className="flex justify-end">
        <button type="button" className="ui-button ui-button-md ui-button-primary rounded-full" onClick={onDone}>{t("common.done")}</button>
      </div>
    </div>
  );
}

function InviteForm({ busy, error, onMake }: { busy: boolean; error: string | null; onMake: (way: Way) => void }) {
  const [way, setWay] = useState<Way>("address");
  const id = useId();
  const choices = [
    { value: "address", label: t("linkedServers.wayAddress"), hint: t("linkedServers.wayAddressHint") },
    { value: "relay", label: t("linkedServers.wayRelay"), hint: t("linkedServers.wayRelayHint") },
  ] as const;
  const make = (event: FormEvent) => {
    event.preventDefault();
    if (!busy) onMake(way);
  };
  return (
    <form data-linked-server-make="" onSubmit={make} className="flex flex-col gap-2 px-4 pb-4 pt-3">
      <fieldset disabled={busy} className="flex flex-col gap-2">
        <legend className="mb-2 text-[13px] font-medium leading-[18px] text-ink">{t("linkedServers.way")}</legend>
        {choices.map(({ value, label, hint }) => (
          <label key={value} className="flex items-start gap-2 text-[13px] leading-[18px] text-ink">
            <input type="radio" name={id} value={value} checked={way === value} onChange={() => setWay(value)} aria-describedby={`${id}-${value}`} className="mt-0.5 shrink-0" />
            <span className="flex min-w-0 flex-col">
              {label}
              <span id={`${id}-${value}`} className="text-[12px] leading-4 text-ink-secondary">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
        <button type="submit" disabled={busy} className="ui-button ui-button-md ui-button-primary rounded-full">
          {t(busy ? "linkedAgents.making" : "linkedServers.makeInvite")}
        </button>
      </div>
    </form>
  );
}

function JoinForm({ busy, error, onJoin }: { busy: boolean; error: string | null; onJoin: (invite: string) => void }) {
  const [invite, setInvite] = useState("");
  const canJoin = !busy && invite.trim() !== "";
  const join = (event: FormEvent) => {
    event.preventDefault();
    if (canJoin) onJoin(invite.trim());
  };
  return (
    <form data-linked-server-join="" onSubmit={join} className="flex flex-col gap-2 px-4 pb-4 pt-3">
      <SettingsField label={t("linkedServers.invite")} hint={t("linkedServers.inviteHint")}>
        <input type="text" value={invite} disabled={busy} maxLength={4096} onChange={(event) => setInvite(event.target.value)}
          placeholder="seira-link:…" autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} className={SETTINGS_INPUT} />
      </SettingsField>
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
        <button type="submit" disabled={!canJoin} className="ui-button ui-button-md ui-button-primary rounded-full">
          {t(busy ? "linkedServers.joining" : "linkedServers.join")}
        </button>
      </div>
    </form>
  );
}

/** Only what the admin changed is sent, so a new limit alone leaves the list of bots as it is. A changed list holds only
 * ticked bots on screen; a bot that is not on this page drops out of it, and the form says so.
 * Known open risk: the server takes the whole list, so a change by another admin between the read at Edit and the save is
 * lost. The form is keyed by the saved bots and limit, so a change it does see starts it over. */
function EditForm({ server, busy, saving, error, onSave, onClose }: { server: ServerLink; busy: boolean; saving: boolean; error: string | null; onSave: (patch: Patch) => void; onClose: () => void }) {
  const { state } = useStore();
  const bots = state.bots.filter((bot) => !bot.hidden || server.exposed.includes(bot.id));
  const [picked, setPicked] = useState<string[]>(server.exposed);
  const [cap, setCap] = useState<Cap>(server.cap);
  const toggle = (id: string) => setPicked((now) => (now.includes(id) ? now.filter((one) => one !== id) : [...now, id]));
  const unseen = server.exposed.some((id) => !state.bots.some((bot) => bot.id === id));
  const moved = unseen || bots.some((bot) => picked.includes(bot.id) !== server.exposed.includes(bot.id));
  const patch: Patch = {
    ...(moved ? { exposed: picked.filter((id) => bots.some((bot) => bot.id === id)) } : {}),
    ...(cap !== server.cap ? { cap } : {}),
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!busy && Object.keys(patch).length > 0) onSave(patch);
  };
  return (
    <form data-linked-server-edit="" onSubmit={save} className="flex flex-col gap-2 px-4 pb-4 pt-1">
      <p className="text-[12px] leading-4 text-ink-secondary">{t("linkedServers.botsHint", { name: server.name })}</p>
      {bots.length === 0 && <p className="text-[12px] leading-4 text-ink-secondary">{t("linkedAgents.botsNone")}</p>}
      {bots.map((bot) => (
        <label key={bot.id} className="flex items-center gap-2 text-[13px] leading-[18px] text-ink">
          <input type="checkbox" checked={picked.includes(bot.id)} disabled={busy} onChange={() => toggle(bot.id)} />
          {bot.hidden ? t("linkedServers.hiddenBot", { bot: bot.name }) : bot.name}
        </label>
      ))}
      {unseen && <p className="text-[12px] leading-4 text-ink-secondary">{t("linkedServers.unseenDrops")}</p>}
      <SettingsField label={t("linkedAgents.cap")} hint={t("linkedServers.capHint")}>
        <Select value={cap} disabled={busy} onChange={(event) => setCap(event.target.value as Cap)}>
          {CAPS.map((one) => <option key={one} value={one}>{t(`approvalMode.${one}.label`)}</option>)}
        </Select>
      </SettingsField>
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
        <button type="button" disabled={saving} onClick={onClose} className="ui-button ui-button-sm">{t("linkedAgents.cancel")}</button>
        <button type="submit" disabled={busy || Object.keys(patch).length === 0} className="ui-button ui-button-md ui-button-primary rounded-full">
          {t(saving ? "linkedAgents.savingChanges" : "linkedAgents.saveChanges")}
        </button>
      </div>
    </form>
  );
}

/** The Seira servers linked to this one. The page around it loads the list; `reload` reads it again. */
export function LinkedServersGroup({ servers, relay, loadError, onChange, reload }: {
  servers: ServerLink[] | null;
  /** This server can also make an invite through Seira Relay. */
  relay: boolean;
  loadError: boolean;
  onChange: (change: (now: ServerLink[]) => ServerLink[]) => void;
  reload: () => Promise<boolean>;
}) {
  const { state } = useStore();
  const [panel, setPanel] = useState<Panel>(null);
  const [made, setMade] = useState<Invite | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The list is read again as Edit opens, and the form waits for it, so it starts from the bots shared now. */
  const [reading, setReading] = useState(false);
  const lastEdit = useRef(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const inviteButton = useRef<HTMLButtonElement>(null);
  /** The button that gets the focus when the one in use goes away. */
  const focusNext = useRef<"invite" | { remove: string } | null>(null);
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => {
    const next = focusNext.current;
    if (!next || busy !== null) return;
    focusNext.current = null;
    (next === "invite" ? inviteButton.current : removeButtons.current.get(next.remove))?.focus();
  });

  const show = (next: Panel) => { setPanel(next); setError(null); setNotice(null); };
  const edit = (id: string) => {
    show({ edit: id });
    setReading(true);
    const mine = ++lastEdit.current;
    void reload().then((read) => {
      if (!alive.current || mine !== lastEdit.current) return;
      setReading(false);
      if (read) return;
      setPanel((now) => (typeof now === "object" && now !== null && "edit" in now ? null : now));
      setError(t("linkedServers.loadFailed"));
    });
  };
  const run = async (what: string, work: () => Promise<() => void>) => {
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      const done = await work();
      if (alive.current) done();
    } catch (cause) {
      if (alive.current) setError(failure(cause));
    } finally { if (alive.current) setBusy(null); }
  };
  const upsert = (server: ServerLink) => onChange((now) => (now.some((one) => one.id === server.id) ? now.map((one) => (one.id === server.id ? server : one)) : [...now, server]));

  const makeInvite = (way: Way) => {
    // The server refuses a second relay invite while one is open, so the one on screen stays until a new one is made.
    if (way === "address") setMade(null);
    void run("invite", async () => {
      const answer: Invite = await api(`${BASE}/invites`, { method: "POST", ...(way === "relay" ? { body: JSON.stringify({ relay: true }) } : {}) });
      if (typeof answer.invite !== "string" || !Number.isFinite(answer.expiresAt)) throw new Error("not an invite");
      return () => {
        setMade({ invite: answer.invite, expiresAt: answer.expiresAt });
        if (panel === "invite") { setPanel(null); focusNext.current = "invite"; }
      };
    });
  };
  const inviteClicked = () => {
    if (panel === "invite") return show(null);
    if (relay) return show("invite");
    setPanel(null);
    makeInvite("address");
  };
  const join = (invite: string) => void run("join", async () => {
    const server = serverLink((await api(`${BASE}/join`, { method: "POST", body: JSON.stringify({ invite }) }))?.server);
    return () => { upsert(server); setPanel(null); setNotice(t("linkedServers.joined", { name: server.name })); };
  });
  const save = (id: string, patch: Patch) => void run(id, async () => {
    const server = serverLink((await api(`${BASE}/${id}`, { method: "PATCH", body: JSON.stringify(patch) }))?.server);
    return () => { upsert(server); setPanel(null); setNotice(t("linkedAgents.changesSaved")); };
  });
  const remove = (id: string) => void run(id, async () => {
    await api(`${BASE}/${id}`, { method: "DELETE" });
    return () => { onChange((now) => now.filter((one) => one.id !== id)); setPanel(null); focusNext.current = "invite"; setNotice(t("linkedServers.removed")); };
  });

  const editing = typeof panel === "object" && panel !== null && "edit" in panel ? panel.edit : null;
  const removing = typeof panel === "object" && panel !== null && "remove" in panel ? panel.remove : null;
  const reach = (server: ServerLink) => {
    const listed = state.bots.filter((bot) => server.exposed.includes(bot.id));
    const names = (hidden: boolean) => listed.filter((bot) => Boolean(bot.hidden) === hidden).map((bot) => bot.name).join(", ");
    const now = names(false), later = names(true);
    const unseen = server.exposed.some((id) => !state.bots.some((bot) => bot.id === id));
    return [
      now ? t("linkedServers.reaches", { bots: now }) : unseen ? "" : t("linkedServers.noBots"),
      later && t("linkedServers.reachesHidden", { bots: later }),
      unseen && t("linkedServers.reachesUnseen"),
    ].filter(Boolean).join(" ");
  };

  const waiting = busy !== null || (servers === null && !loadError);
  return (
    <SettingsGroup label={t("linkedServers.title")} block="linked-servers" description={t("linkedServers.description")}
      actions={<>
        <button ref={inviteButton} type="button" disabled={waiting} className="ui-button ui-button-sm" aria-expanded={relay || panel === "invite" ? panel === "invite" : undefined} onClick={inviteClicked}>
          {t(panel === "invite" ? "common.close" : busy === "invite" ? "linkedAgents.making" : "linkedServers.makeInvite")}
        </button>
        <button type="button" disabled={waiting} className="ui-button ui-button-sm" aria-expanded={panel === "join"} onClick={() => show(panel === "join" ? null : "join")}>
          {t(panel === "join" ? "common.close" : "linkedServers.useInvite")}
        </button>
      </>}>
      <SettingsRows>
        {servers === null && !loadError && <SettingsSkeletonRows />}
        {loadError && <SettingsEmptyRow><span role="alert" className="text-danger">{t("linkedServers.loadFailed")}</span></SettingsEmptyRow>}
        {made && <InviteCard made={made} onDone={() => { setMade(null); focusNext.current = "invite"; void reload(); }} />}
        {panel === "invite" && <InviteForm busy={busy === "invite"} error={error} onMake={makeInvite} />}
        {panel === "join" && <JoinForm busy={busy === "join"} error={error} onJoin={join} />}
        {servers?.length === 0 && !made && panel !== "join" && panel !== "invite" && <SettingsEmptyRow>{t("linkedServers.empty")}</SettingsEmptyRow>}
        {servers?.map((server) => (
          <Fragment key={server.id}>
            <SettingRow title={server.name}
              subtitle={<><StatusDot tone={server.state === "online" ? "success" : server.state === "offline" ? "warning" : null} />{t(`linkedAgents.state.${server.state}`)}
                {server.state !== "ended" && <> · {t("linkedServers.limit", { level: t(`approvalMode.${server.cap}.label`) })}</>}</>}
              message={removing === server.id ? t("linkedServers.removeAsk") : server.state === "ended" ? t("linkedServers.endedHint") : reach(server)}>
              {removing === server.id ? <>
                <button type="button" disabled={busy !== null} data-danger="" onClick={() => remove(server.id)} className="ui-button ui-button-sm">{t("linkedServers.removeConfirm")}</button>
                <button key="cancel" type="button" autoFocus disabled={busy !== null} onClick={() => { focusNext.current = { remove: server.id }; show(null); }} className="ui-button ui-button-sm">{t("linkedAgents.cancel")}</button>
              </> : <>
                {server.state !== "ended" && <button type="button" disabled={busy !== null} aria-expanded={editing === server.id} aria-label={t("linkedAgents.editFor", { name: server.name })}
                  onClick={() => (editing === server.id ? show(null) : edit(server.id))} className="ui-button ui-button-sm">{t("linkedAgents.edit")}</button>}
                <button type="button" ref={(node) => { if (node) removeButtons.current.set(server.id, node); else removeButtons.current.delete(server.id); }} disabled={busy !== null} aria-label={t("linkedAgents.removeFor", { name: server.name })} onClick={() => show({ remove: server.id })} className="ui-button ui-button-sm">{t("linkedAgents.remove")}</button>
              </>}
            </SettingRow>
            {editing === server.id && server.state !== "ended" && <EditForm key={JSON.stringify([server.exposed, server.cap])} server={server} busy={busy !== null || reading} saving={busy !== null} error={error} onSave={(patch) => save(server.id, patch)} onClose={() => show(null)} />}
          </Fragment>
        ))}
        {error && panel !== "join" && panel !== "invite" && editing === null && <SettingsEmptyRow><span role="alert" className="text-danger">{error}</span></SettingsEmptyRow>}
        {notice && <SettingsEmptyRow><span role="status">{notice}</span></SettingsEmptyRow>}
      </SettingsRows>
    </SettingsGroup>
  );
}
