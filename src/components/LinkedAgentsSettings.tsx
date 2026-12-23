import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy } from "lucide-react";
import { ApiError } from "@/state/api";
import { api, useStore } from "@/state/store";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { LinkedServersGroup, relayOffered, serverLinks, type ServerLink } from "./LinkedServersGroup";
import { Select } from "./Select";
import { SETTINGS_INPUT, SettingRow, SettingsEmptyRow, SettingsField, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { SettingsSkeletonRows } from "./settings/SettingsStates";

const CAPS = ["ask", "edits", "auto"] as const;
type Cap = typeof CAPS[number];
/** What a change sends: only the fields that differ, so a field left alone keeps its value on the server.
 * Security invariant: a token goes with the address on screen, so it never reaches an address the admin did not see. */
interface AgentPatch { name?: string; url?: string | null; token?: string; cap?: Cap; inbound?: false }

interface CardUrl { bot: string; url: string }

export interface LinkedAgent {
  id: string;
  kind: "a2a";
  name: string;
  exposed?: string[];
  cap: Cap;
  state: "online" | "offline" | "ended";
  outbound: { url: string; hasToken: boolean } | null;
  inbound: { urls: CardUrl[] } | null;
  problem: string | null;
}

type LinkedServerAnswer = LinkedAgent | ServerLink;
interface MadeAnswer { server: LinkedAgent; token?: string; urls: CardUrl[] }
/** A token the server made. It lives only in this state: closing the card, leaving the page or removing the agent drops it. */
interface Reveal { id: string; name: string; token: string; urls: CardUrl[] }

const BASE = "/api/linked-servers";
const isAgent = (server: LinkedServerAnswer): server is LinkedAgent => server.kind === "a2a";
const failure = (cause: unknown) => (cause instanceof ApiError && cause.status < 500 ? cause.message : t("linkedAgents.failed"));

function CopyLine({ value, label }: { value: string; label: string }) {
  const { state, copy } = useCopyFeedback(value);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <code className="min-w-0 select-all break-all font-mono text-[12px] leading-4 text-ink">{value}</code>
      <button type="button" onClick={copy} aria-label={state === "failed" ? t("common.copyFailed") : label}
        className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ink-secondary hover:bg-menu-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus">
        {state === "copied" ? <Check size={12} className="text-success" /> : <Copy size={12} />}
      </button>
    </span>
  );
}

function TokenCard({ reveal, onDone }: { reveal: Reveal; onDone: () => void }) {
  return (
    <div data-linked-agent-token="" role="status" className="flex flex-col gap-2 px-4 py-3">
      <p className="text-[13px] font-medium leading-[18px] text-ink">{t("linkedAgents.tokenTitle", { name: reveal.name })}</p>
      <p className="text-[12px] leading-4 text-ink-secondary">{t("linkedAgents.tokenOnce")}</p>
      <CopyLine value={reveal.token} label={t("linkedAgents.copyToken")} />
      {reveal.urls.length > 0 && <>
        <p className="mt-1 text-[12px] leading-4 text-ink-secondary">{t("linkedAgents.cardAddresses")}</p>
        {reveal.urls.map((one) => <CopyLine key={one.url} value={one.url} label={t("linkedAgents.copyAddress")} />)}
      </>}
      <div className="flex justify-end">
        <button type="button" className="ui-button ui-button-md ui-button-primary rounded-full" data-linked-agent-token-done="" onClick={onDone}>{t("linkedAgents.tokenDone")}</button>
      </div>
    </div>
  );
}

/** The bots of this server one agent may call. Only ticked bots on the list are saved, so an id of a hidden or deleted bot drops out. */
function BotPicker({ agent, busy, onSave, onClose }: { agent: LinkedAgent; busy: boolean; onSave: (ids: string[]) => void; onClose: () => void }) {
  const { state } = useStore();
  const bots = state.bots.filter((bot) => !bot.hidden);
  const [picked, setPicked] = useState<string[]>(() => agent.exposed ?? []);
  const save = () => onSave(picked.filter((id) => bots.some((bot) => bot.id === id)));
  const toggle = (id: string) => setPicked((now) => (now.includes(id) ? now.filter((one) => one !== id) : [...now, id]));
  return (
    <div data-linked-agent-bots="" className="flex flex-col gap-2 px-4 pb-4 pt-1">
      <p className="text-[12px] leading-4 text-ink-secondary">{t("linkedAgents.botsHint", { name: agent.name })}</p>
      {bots.length === 0 && <p className="text-[12px] leading-4 text-ink-secondary">{t("linkedAgents.botsNone")}</p>}
      {bots.map((bot) => (
        <label key={bot.id} className="flex items-center gap-2 text-[13px] leading-[18px] text-ink">
          <input type="checkbox" checked={picked.includes(bot.id)} disabled={busy} onChange={() => toggle(bot.id)} />
          {bot.name}
        </label>
      ))}
      <div className="flex items-center justify-end gap-2">
        <button type="button" disabled={busy} onClick={onClose} className="ui-button ui-button-sm">{t("linkedAgents.cancel")}</button>
        <button type="button" disabled={busy} data-linked-agent-bots-save="" onClick={save} className="ui-button ui-button-md ui-button-primary rounded-full">
          {busy ? t("linkedAgents.savingBots") : t("linkedAgents.saveBots")}
        </button>
      </div>
    </div>
  );
}

/** The typed token lives only in this form: it is cleared as it is sent, and closing the form drops it. */
function EditForm({ agent, busy, error, onSave, onClose }: { agent: LinkedAgent; busy: boolean; error: string | null; onSave: (patch: AgentPatch) => void; onClose: () => void }) {
  const [name, setName] = useState(agent.name);
  const [url, setUrl] = useState(agent.outbound?.url ?? "");
  const [token, setToken] = useState("");
  const [cap, setCap] = useState<Cap>(agent.cap);
  const [inbound, setInbound] = useState(agent.inbound !== null);
  const [sentToken, setSentToken] = useState(false);
  const address = url.trim();
  const sendsToken = address !== "" && token !== "";
  const patch: AgentPatch = {
    ...(name.trim() !== agent.name ? { name: name.trim() } : {}),
    ...(sendsToken || address !== (agent.outbound?.url ?? "") ? { url: address || null } : {}),
    ...(sendsToken ? { token } : {}),
    ...(cap !== agent.cap ? { cap } : {}),
    ...(agent.inbound && !inbound ? { inbound: false as const } : {}),
  };
  const canSave = !busy && name.trim() !== "" && (address !== "" || inbound) && Object.keys(patch).length > 0;
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSentToken(sendsToken);
    setToken("");
    onSave(patch);
  };
  return (
    <form data-linked-agent-edit="" onSubmit={save} className="flex flex-col gap-2 px-4 pb-4 pt-1">
      <SettingsField label={t("linkedAgents.name")}>
        <input type="text" value={name} disabled={busy} maxLength={200} onChange={(event) => setName(event.target.value)}
          autoComplete="off" spellCheck={false} className={SETTINGS_INPUT} />
      </SettingsField>
      <SettingsField label={t("linkedAgents.address")} hint={t("linkedAgents.addressHint")}>
        <input type="text" value={url} disabled={busy} onChange={(event) => setUrl(event.target.value)}
          placeholder="https://agent.example.com" autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} className={SETTINGS_INPUT} />
      </SettingsField>
      <SettingsField label={t("linkedAgents.sendToken")} hint={t(!agent.outbound?.hasToken ? "linkedAgents.sendTokenHint" : address ? "linkedAgents.keepTokenHint" : "linkedAgents.dropTokenHint")}>
        <input type="password" value={token} disabled={busy || !address} onChange={(event) => setToken(event.target.value)}
          autoCapitalize="none" autoCorrect="off" autoComplete="new-password" spellCheck={false} className={SETTINGS_INPUT} />
      </SettingsField>
      <SettingsField label={t("linkedAgents.cap")} hint={t("linkedAgents.capHint")}>
        <Select value={cap} disabled={busy} onChange={(event) => setCap(event.target.value as Cap)}>
          {CAPS.map((one) => <option key={one} value={one}>{t(`approvalMode.${one}.label`)}</option>)}
        </Select>
      </SettingsField>
      {agent.inbound && <>
        <label className="flex items-center gap-2 text-[13px] leading-[18px] text-ink">
          <input type="checkbox" checked={inbound} disabled={busy} onChange={(event) => setInbound(event.target.checked)} />
          {t("linkedAgents.inbound")}
        </label>
        {!inbound && <p className="text-[12px] leading-4 text-ink-secondary">{t("linkedAgents.callsOffHint")}</p>}
      </>}
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}{sentToken && !token && ` ${t("linkedAgents.tokenNotSaved")}`}</p>}
      <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
        <button type="button" disabled={busy} onClick={onClose} className="ui-button ui-button-sm">{t("linkedAgents.cancel")}</button>
        <button type="submit" disabled={!canSave} className="ui-button ui-button-md ui-button-primary rounded-full">
          {busy ? t("linkedAgents.savingChanges") : t("linkedAgents.saveChanges")}
        </button>
      </div>
    </form>
  );
}

export function LinkedAgentsSettings() {
  const [servers, setServers] = useState<ServerLink[] | null>(null);
  const [agents, setAgents] = useState<LinkedAgent[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [serversError, setServersError] = useState(false);
  /** Goes up with each change to the servers here, so an answer read before the change is not used. */
  const serversChanged = useRef(0);
  const lastRead = useRef(0);
  const [relay, setRelay] = useState(false);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [inbound, setInbound] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    void api(BASE, { signal: controller.signal })
      .then((answer: { servers?: LinkedServerAnswer[] }) => {
        if (controller.signal.aborted) return;
        const links = answer.servers ?? [];
        setAgents(links.filter(isAgent));
        setRelay(relayOffered(answer));
        try { setServers(serverLinks(answer)); } catch { setServersError(true); }
      })
      .catch(() => { if (!controller.signal.aborted) { setLoadError(true); setServersError(true); } });
    return () => { alive.current = false; controller.abort(); };
  }, []);

  /** A server joins from its own side, so the list is read again after an invite. A failed read keeps the list on screen, and answers false. */
  const reloadServers = async (): Promise<boolean> => {
    const before = serversChanged.current, read = ++lastRead.current;
    try {
      const answer: unknown = await api(BASE), links = serverLinks(answer);
      if (!alive.current || read !== lastRead.current) return true;
      if (before !== serversChanged.current) return await reloadServers();
      setServers(links);
      setRelay(relayOffered(answer));
      setServersError(false);
      return true;
    } catch { return false; }
  };
  const changeServers = (change: (now: ServerLink[]) => ServerLink[]) => {
    serversChanged.current += 1;
    setServers((now) => change(now ?? []));
  };

  const upsert = (server: LinkedAgent) => setAgents((now) => (now ?? []).some((one) => one.id === server.id)
    ? (now ?? []).map((one) => (one.id === server.id ? server : one))
    : [...(now ?? []), server]);

  const hasAddress = url.trim() !== "";
  const canAdd = name.trim() !== "" && (hasAddress || inbound) && busy === null;

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!canAdd) return;
    const sentToken = token;
    setBusy("add");
    setError(null);
    setNotice(null);
    setReveal(null);
    setToken("");
    try {
      const made: MadeAnswer = await api(`${BASE}/a2a`, {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), inbound, ...(hasAddress ? { url: url.trim() } : {}), ...(hasAddress && sentToken ? { token: sentToken } : {}) }),
      });
      if (!alive.current) return;
      upsert(made.server);
      if (made.token) setReveal({ id: made.server.id, name: made.server.name, token: made.token, urls: made.urls });
      setName("");
      setUrl("");
      setInbound(true);
      setOpen(false);
    } catch (cause) {
      if (alive.current) setError(failure(cause));
    } finally { if (alive.current) setBusy(null); }
  };

  const newToken = async (agent: LinkedAgent) => {
    setEditing(null);
    setBusy(agent.id);
    setError(null);
    setNotice(null);
    setReveal(null);
    try {
      const made: MadeAnswer = await api(`${BASE}/${agent.id}/token`, { method: "POST" });
      if (!alive.current) return;
      upsert(made.server);
      setReveal({ id: agent.id, name: made.server.name, token: made.token ?? "", urls: made.urls });
    } catch (cause) {
      if (alive.current) setError(failure(cause));
    } finally { if (alive.current) setBusy(null); }
  };

  const saveChanges = async (agent: LinkedAgent, patch: AgentPatch) => {
    setBusy(agent.id);
    setError(null);
    setNotice(null);
    try {
      const made: { server: LinkedAgent } = await api(`${BASE}/${agent.id}`, { method: "PATCH", body: JSON.stringify(patch) });
      if (!alive.current) return;
      upsert(made.server);
      if (!made.server.inbound) setReveal((now) => (now?.id === agent.id ? null : now));
      setEditing(null);
      setNotice(t("linkedAgents.changesSaved"));
    } catch (cause) {
      if (alive.current) setError(failure(cause));
    } finally { if (alive.current) setBusy(null); }
  };

  const saveBots = async (agent: LinkedAgent, exposed: string[]) => {
    setBusy(agent.id);
    setError(null);
    setNotice(null);
    try {
      const made: { server: LinkedAgent } = await api(`${BASE}/${agent.id}`, { method: "PATCH", body: JSON.stringify({ exposed }) });
      if (!alive.current) return;
      upsert(made.server);
      setChoosing(null);
      setNotice(t("linkedAgents.botsSaved"));
    } catch (cause) {
      if (alive.current) setError(failure(cause));
    } finally { if (alive.current) setBusy(null); }
  };

  const remove = async (agent: LinkedAgent) => {
    setBusy(agent.id);
    setError(null);
    setNotice(null);
    try {
      await api(`${BASE}/${agent.id}`, { method: "DELETE" });
      if (!alive.current) return;
      setAgents((now) => (now ?? []).filter((one) => one.id !== agent.id));
      setReveal((now) => (now?.id === agent.id ? null : now));
      setConfirming(null);
      setNotice(t("linkedAgents.removed"));
    } catch (cause) {
      if (alive.current) setError(failure(cause));
    } finally { if (alive.current) setBusy(null); }
  };

  const stateText = (agent: LinkedAgent) => (agent.state === "online" ? t("linkedAgents.state.online") : agent.state === "offline" ? t("linkedAgents.state.offline") : t("linkedAgents.state.ended"));

  return <>
    <LinkedServersGroup servers={servers} relay={relay} loadError={serversError} reload={reloadServers} onChange={changeServers} />
    <SettingsGroup label={t("linkedAgents.title")} block="linked-agents" description={t("linkedAgents.description")}
      actions={<button type="button" className="ui-button ui-button-sm" aria-expanded={open} data-linked-agent-open="" onClick={() => { setOpen(!open); setEditing(null); setError(null); }}>
        {open ? t("common.close") : t("linkedAgents.add")}
      </button>}>
      <SettingsRows>
        {agents === null && !loadError && <SettingsSkeletonRows />}
        {loadError && <SettingsEmptyRow><span role="alert" className="text-danger">{t("linkedAgents.loadFailed")}</span></SettingsEmptyRow>}
        {agents?.length === 0 && !open && !reveal && <SettingsEmptyRow>{t("linkedAgents.empty")}</SettingsEmptyRow>}
        {open && (
          <form data-linked-agent-form="" onSubmit={(event) => void add(event)} className="flex flex-col gap-2 px-4 pb-4 pt-3">
            <SettingsField label={t("linkedAgents.name")}>
              <input type="text" value={name} disabled={busy !== null} maxLength={200} onChange={(event) => { setName(event.target.value); setError(null); }}
                placeholder={t("linkedAgents.namePlaceholder")} autoComplete="off" spellCheck={false} className={SETTINGS_INPUT} />
            </SettingsField>
            <SettingsField label={t("linkedAgents.address")} hint={t("linkedAgents.addressHint")}>
              <input type="text" value={url} disabled={busy !== null} onChange={(event) => { setUrl(event.target.value); setError(null); }}
                placeholder="https://agent.example.com" autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} className={SETTINGS_INPUT} />
            </SettingsField>
            <SettingsField label={t("linkedAgents.sendToken")} hint={t("linkedAgents.sendTokenHint")}>
              <input type="password" value={token} disabled={busy !== null || !hasAddress} onChange={(event) => setToken(event.target.value)}
                autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} className={SETTINGS_INPUT} />
            </SettingsField>
            <label className="flex items-center gap-2 text-[13px] leading-[18px] text-ink">
              <input type="checkbox" checked={inbound} disabled={busy !== null} onChange={(event) => { setInbound(event.target.checked); setError(null); }} />
              {t("linkedAgents.inbound")}
            </label>
            {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
            <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
              <button type="submit" disabled={!canAdd} className="ui-button ui-button-md ui-button-primary rounded-full">
                {busy === "add" ? t("linkedAgents.adding") : t("linkedAgents.save")}
              </button>
            </div>
          </form>
        )}
        {reveal && <TokenCard reveal={reveal} onDone={() => setReveal(null)} />}
        {agents?.map((agent) => (
          <Fragment key={agent.id}>
          <SettingRow title={agent.name}
            subtitle={<><StatusDot tone={agent.state === "online" ? "success" : agent.state === "offline" ? "warning" : null} />{stateText(agent)}
              {agent.outbound && <> · <span className="break-all">{agent.outbound.url}</span></>}
              {agent.inbound && <> · {t("linkedAgents.callsIn")}</>}</>}
            message={agent.problem ?? undefined}>
            {confirming === agent.id ? <>
              <span className="text-[12px] leading-4 text-ink-secondary">{t("linkedAgents.removeAsk")}</span>
              <button type="button" disabled={busy !== null} data-danger="" data-linked-agent-remove-confirm="" onClick={() => void remove(agent)} className="ui-button ui-button-sm">{t("linkedAgents.removeConfirm")}</button>
              <button type="button" disabled={busy !== null} onClick={() => setConfirming(null)} className="ui-button ui-button-sm">{t("linkedAgents.cancel")}</button>
            </> : <>
              {agent.inbound && <button type="button" disabled={busy !== null} data-linked-agent-bots-button="" aria-expanded={choosing === agent.id} aria-label={t("linkedAgents.botsFor", { name: agent.name })} onClick={() => { setChoosing(choosing === agent.id ? null : agent.id); setEditing(null); setError(null); setNotice(null); }} className="ui-button ui-button-sm">{t("linkedAgents.bots")}</button>}
              <button type="button" disabled={busy !== null} data-linked-agent-edit-button="" aria-expanded={editing === agent.id} aria-label={t("linkedAgents.editFor", { name: agent.name })} onClick={() => { setEditing(editing === agent.id ? null : agent.id); setOpen(false); setChoosing(null); setConfirming(null); setError(null); setNotice(null); }} className="ui-button ui-button-sm">{t("linkedAgents.edit")}</button>
              <button type="button" disabled={busy !== null} data-linked-agent-token-button="" aria-label={t("linkedAgents.newTokenFor", { name: agent.name })} onClick={() => void newToken(agent)} className="ui-button ui-button-sm">
                {busy === agent.id && editing === null && choosing !== agent.id ? t("linkedAgents.making") : t("linkedAgents.newToken")}
              </button>
              <button type="button" disabled={busy !== null} data-linked-agent-remove="" aria-label={t("linkedAgents.removeFor", { name: agent.name })} onClick={() => { setConfirming(agent.id); setEditing(null); }} className="ui-button ui-button-sm">{t("linkedAgents.remove")}</button>
            </>}
          </SettingRow>
          {choosing === agent.id && <BotPicker agent={agent} busy={busy === agent.id} onSave={(ids) => void saveBots(agent, ids)} onClose={() => setChoosing(null)} />}
          {editing === agent.id && <EditForm agent={agent} busy={busy !== null} error={error} onSave={(patch) => void saveChanges(agent, patch)} onClose={() => { setEditing(null); setError(null); }} />}
          </Fragment>
        ))}
        {!open && !editing && error && <SettingsEmptyRow><span role="alert" className="text-danger">{error}</span></SettingsEmptyRow>}
        {notice && <SettingsEmptyRow><span role="status">{notice}</span></SettingsEmptyRow>}
      </SettingsRows>
    </SettingsGroup>
  </>;
}
