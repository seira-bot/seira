import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import type { ServerClaimEvent, ServerInstallEvent } from "@/types/ogb";
import { openExternalLink } from "@/lib/app-links";
import { productName } from "@/lib/brand";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { Select } from "./Select";
import { ServerCreateForm } from "./ServerCreateForm";
import { ACTIONS, BackLink, Checklist, FIELD, Heading, LINK, PRIMARY_WIDE, QUIET_WIDE, type StepState } from "./cloud-buy/parts";

type Method = "password" | "key" | "agent";
type Check = { id: string; level: "ok" | "fix" | "note"; sentence: string };
type Step = { id: string; state: "now" | "done"; sentence: string | null };
type Failed = { reason: string; step: string | null; sentence: string | null; source: "saved" | "system" | "both" | null; server?: string | null; address?: string | null; left?: boolean };
type Installed = { address: string; sentence: string | null };
type ClonePlace = { id: string; name: string; origin: string };
type Screen =
  | { name: "form" }
  | { name: "working"; phase: string }
  | { name: "hostKey"; host: string; fingerprint: string }
  | { name: "checks"; items: Check[]; ok: boolean }
  | { name: "install"; steps: Step[]; email: string | null; again: boolean }
  | { name: "ready"; address: string }
  | ({ name: "installed" } & Installed)
  | ({ name: "failed" } & Failed);

const PHASE_KEY: Record<string, LocaleKey> = {
  connecting: "serverInstall.phase.connecting", rights: "serverInstall.phase.rights", upload: "serverInstall.phase.upload",
  checking: "serverInstall.phase.checking", installing: "serverInstall.phase.installing",
  handover: "serverInstall.phase.handover", removing: "serverInstall.phase.removing",
  creating: "serverCreate.phase.creating", booting: "serverCreate.phase.booting",
};
const FAILURE_KEY: Record<string, LocaleKey> = {
  "clone.unknown": "serverInstall.fail.clone.unknown", "clone.silent": "serverInstall.fail.clone.silent", "clone.signedOut": "serverInstall.fail.clone.signedOut",
  "clone.unsupported": "serverInstall.fail.clone.unsupported", "clone.busy": "serverInstall.fail.clone.busy", "clone.refused": "serverInstall.fail.clone.refused", "clone.left": "serverInstall.fail.clone.left", "clone.hostKey": "serverInstall.fail.clone.hostKey",
  address: "serverInstall.fail.address", user: "serverInstall.fail.user", email: "serverInstall.fail.email", auth: "serverInstall.fail.auth",
  keyUnreadable: "serverInstall.fail.keyUnreadable", keyNeedsPassphrase: "serverInstall.fail.keyNeedsPassphrase", keyPassphrase: "serverInstall.fail.keyPassphrase",
  keyOldFormat: "serverInstall.fail.keyOldFormat",
  unreachable: "serverInstall.fail.unreachable", timeout: "serverInstall.fail.timeout", hostKeyChanged: "serverInstall.fail.hostKeyChanged",
  hostKeyDeclined: "serverInstall.fail.hostKeyDeclined", notAdmin: "serverInstall.fail.notAdmin", sudoPassword: "serverInstall.fail.sudoPassword",
  upload: "serverInstall.fail.upload", dropped: "serverInstall.fail.dropped", installer: "serverInstall.fail.installer", pairFailed: "serverInstall.fail.pairFailed",
  adminPasswordNeeded: "serverInstall.fail.adminPasswordNeeded", sudoRefused: "serverInstall.fail.sudoRefused", notLinux: "serverInstall.fail.notLinux", macServer: "serverInstall.fail.macServer",
  "create.token": "serverCreate.fail.token", "create.tokenReadOnly": "serverCreate.fail.tokenReadOnly", "create.limit": "serverCreate.fail.limit",
  "create.unavailable": "serverCreate.fail.unavailable", "create.providerUnreachable": "serverCreate.fail.providerUnreachable",
  "create.provider": "serverCreate.fail.provider", "create.bootTimeout": "serverCreate.fail.bootTimeout", "create.stopped": "serverCreate.fail.stopped",
};
/** The fixes the installer can make itself once the person agrees, each with the words of its checkbox. */
const OFFERS: Record<string, LocaleKey> = { "docker-install": "serverInstall.docker", "apparmor-install": "serverInstall.apparmor", os: "serverInstall.untestedOs" };
const PAIR_COMMAND = "cd /opt/seira && sudo docker compose exec seira seira pair";
const REMOVE_COMMAND = "cd /opt/seira && sudo docker compose down; cd / && sudo rm -rf /opt/seira";
const CHECK_KEY: Record<string, LocaleKey> = {
  occupied: "serverInstall.check.occupied",
  os: "serverInstall.check.os", "os-unknown": "serverInstall.check.os", arch: "serverInstall.check.arch", cpu: "serverInstall.check.cpu", memory: "serverInstall.check.memory", disk: "serverInstall.check.disk",
  docker: "serverInstall.check.docker", "docker-install": "serverInstall.check.docker-install", outbound: "serverInstall.check.outbound",
  userns: "serverInstall.check.userns", apparmor: "serverInstall.check.apparmor", "apparmor-install": "serverInstall.check.apparmor-install", clock: "serverInstall.check.clock",
  version: "serverInstall.check.version", account: "serverInstall.check.account",
};
const STEP_KEY: Record<string, LocaleKey> = {
  docker: "serverInstall.step.docker", files: "serverInstall.step.files", image: "serverInstall.step.image", sandbox: "serverInstall.step.sandbox",
  signin: "serverInstall.step.signin", start: "serverInstall.step.start", health: "serverInstall.step.health", tunnel: "serverInstall.step.tunnel",
  pair: "serverInstall.step.pair", apparmor: "serverInstall.step.apparmor",
};
const shellWord = (word: string) => (/^[\w.@%+=:,/-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);
const own = (map: Record<string, LocaleKey>, id: string) => (Object.hasOwn(map, id) ? map[id] : undefined);
const checkLabel = (id: string) => t(own(CHECK_KEY, id) ?? "serverInstall.check.unknown");
const stepLabel = (id: string) => t(own(STEP_KEY, id) ?? "serverInstall.step.unknown");
const RANK: Record<string, number> = { ok: 0, note: 1, fix: 2 };
/** One row per check, the ones to fix first, each with the installer's own sentences for a fix or a note under it. */
const checkRows = (items: Check[]) => {
  const rows = new Map<string, { level: Check["level"]; sentences: string[] }>();
  for (const item of items) {
    const row = rows.get(item.id) ?? { level: "ok", sentences: [] };
    if ((RANK[item.level] ?? 0) > (RANK[row.level] ?? 0)) row.level = item.level;
    if (item.level !== "ok" && item.sentence) row.sentences.push(item.sentence);
    rows.set(item.id, row);
  }
  const state = (level: Check["level"]): StepState => (level === "fix" ? "fix" : level === "note" ? "note" : "done");
  return Array.from(rows, ([id, row]) => ({ key: id, state: state(row.level), title: checkLabel(id), detail: row.sentences.join("\n") || null }))
    .sort((a, b) => Number(b.state === "fix") - Number(a.state === "fix"));
};

function Details({ sentences, open }: { sentences: string[]; open?: boolean }) {
  if (!sentences.length) return null;
  return <details data-install-details open={open} className="text-[13px] text-ink-secondary">
    <summary className="cursor-pointer">{t("serverInstall.details")}</summary>
    <ul className="mt-1 flex flex-col gap-1">{sentences.map((sentence, index) => <li key={`${index}-${sentence}`} className="break-words">{sentence}</li>)}</ul>
  </details>;
}

const CHOICE_KEY: Record<"own" | "command" | "create", LocaleKey> = { own: "serverCreate.own", command: "serverClaim.choice", create: "serverCreate.create" };
type ClaimRefusal = "signedOut" | "unsupported" | "busy" | "failed" | "ended";
const REFUSAL_KEY: Record<ClaimRefusal, LocaleKey> = {
  signedOut: "serverClaim.signedOut", unsupported: "serverClaim.unsupported", busy: "serverClaim.busy", failed: "serverClaim.failed", ended: "serverClaim.ended",
};
type ClaimView = { name: "starting" } | { name: "refused"; reason: ClaimRefusal } | { name: "open"; command: string };

/** The third way: the person pastes one command in their server's terminal and the app follows the installation. */
function CommandWay({ bridge, frame, modes, onBack, stopAsk, onActive, onConnected, onUseSsh, onFailed, onInstalled }: {
  bridge: NonNullable<NonNullable<Window["ogb"]>["serverInstall"]>; frame: string; modes: ReactNode; onBack: (() => void) | null; stopAsk: ReactNode;
  onActive: (active: boolean) => void; onConnected: () => void; onUseSsh: () => void; onFailed: (failure: Failed) => void; onInstalled: (server: Installed) => void;
}) {
  const [view, setView] = useState<ClaimView>({ name: "starting" });
  const [checks, setChecks] = useState<Check[]>([]);
  const [steps, setSteps] = useState<Step[]>([]);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const [round, setRound] = useState(0);
  const latest = useRef({ onConnected, onFailed, onInstalled });
  latest.current = { onConnected, onFailed, onInstalled };
  const open = view.name === "open";
  useEffect(() => { onActive(open); return () => onActive(false); }, [open, onActive]);
  useEffect(() => {
    let live = true;
    setView({ name: "starting" }); setChecks([]); setSteps([]); setCopied(null);
    const off = bridge.onClaimEvent?.((event: ServerClaimEvent) => {
      if (!live) return;
      switch (event.type) {
        case "check": setChecks(current => [...current, { id: event.id, level: event.level, sentence: event.sentence }]); break;
        case "checks": setChecks(event.items); break;
        case "step": setSteps(current => [...current.filter(step => step.id !== event.id), { id: event.id, state: event.state === "start" ? "now" : "done", sentence: event.sentence }]); break;
        case "claimStatus":
          if (event.status === "expired" || event.status === "revoked") setView({ name: "refused", reason: "ended" });
          else if (event.status === "signed_out") setView({ name: "refused", reason: "signedOut" });
          break;
        case "failed": latest.current.onFailed({ reason: event.reason, step: event.step, sentence: event.sentence, source: event.source ?? null }); break;
        case "installed": latest.current.onInstalled({ address: event.address, sentence: event.sentence }); break;
        case "connected": latest.current.onConnected(); break;
        default: break;
      }
    });
    void bridge.claimStart?.().then(result => {
      if (!live) return;
      setView(result.ok ? { name: "open", command: result.command } : { name: "refused", reason: result.reason });
    }).catch(() => { if (live) setView({ name: "refused", reason: "failed" }); });
    return () => { live = false; off?.(); void bridge.claimCancel?.().catch(() => {}); };
  }, [bridge, round]);

  const head = <Heading title={t("serverInstall.title")} sub={view.name === "open" ? t("serverClaim.lede", { app: productName() }) : undefined} />;
  const back = onBack ? <div><BackLink label={t("rail.back")} onClick={onBack} /></div> : null;
  if (view.name === "starting") return <div data-server-install="command" className={frame}>
    {back}{head}{modes}
    <p role="status" className="inline-flex items-center gap-2 text-[14px] text-ink-secondary"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t("serverClaim.making")}</p>
  </div>;
  if (view.name === "refused") {
    const { reason } = view;
    return <div data-server-install="command" data-install-command-refused={reason} className={frame}>
      {back}{head}{modes}
      <p role="alert" className="text-[13px] text-ink-secondary">{t(REFUSAL_KEY[reason])}</p>
      <div className={ACTIONS}>
        {reason === "signedOut" && <button type="button" data-install-sign-in onClick={() => void window.ogb?.cloudAccount?.begin().catch(() => {})} className="ui-button ui-button-primary ui-button-pill">{t("settings.account.signIn")}</button>}
        {reason === "unsupported"
          ? <button type="button" data-install-use-ssh onClick={onUseSsh} className={PRIMARY_WIDE}>{t("serverClaim.useSsh")}</button>
          : <button type="button" data-install-command-new onClick={() => setRound(count => count + 1)} className={reason === "signedOut" ? "ui-button ui-button-pill" : PRIMARY_WIDE}>{t(reason === "signedOut" ? "serverClaim.make" : "serverClaim.retry")}</button>}
      </div>
    </div>;
  }
  const progressing = checks.length > 0 || steps.length > 0;
  const copy = () => { void copyText(view.command).then(result => setCopied(result === "copied" ? "yes" : "failed")); };
  return <div data-server-install="command" className={frame}>
    {!progressing && back}{head}
    {stopAsk}
    {!progressing && <>
      {modes}
      <code data-install-command className="select-text whitespace-pre-wrap break-all rounded-md bg-inset px-2 py-1.5 font-mono text-[12px] text-ink">{view.command}</code>
      <div className={ACTIONS}>
        <button type="button" data-install-copy onClick={copy} className="ui-button ui-button-primary ui-button-pill">{copied === "yes" ? t("serverClaim.copied") : t("common.copy")}</button>
        {copied === "failed" && <span role="alert" className="text-[13px] text-danger">{t("common.copyFailed")}</span>}
      </div>
      <p className="text-[12px] leading-4 text-ink-secondary">{t("serverClaim.limit")}</p>
    </>}
    {checks.length > 0 && steps.length === 0 && <Checklist label={t("serverInstall.checks.label")} items={checkRows(checks)} />}
    {steps.length > 0 && <Checklist label={t("serverInstall.progress")} items={steps.map((step, index) => ({ key: `${index}-${step.id}`, state: step.state, title: stepLabel(step.id) }))} />}
    <Details sentences={steps.map(step => step.sentence).filter((sentence): sentence is string => Boolean(sentence))} />
    <p role="status" className="inline-flex items-center gap-2 text-[14px] text-ink-secondary"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t(progressing ? "serverInstall.phase.installing" : "serverClaim.waiting")}</p>
    <div className={ACTIONS}><button type="button" data-install-cancel onClick={onUseSsh} className={LINK}>{t("serverInstall.cancel")}</button></div>
  </div>;
}

const METHOD_KEY: Record<Method, LocaleKey> = { password: "serverInstall.method.password", key: "serverInstall.method.key", agent: "serverInstall.method.agent" };

export function ServerInstallSheet({ onBack, onConnected, onBusy, closeAsked = false, onKeepInstalling, onStop }: {
  onBack: (() => void) | null; onConnected: () => void;
  /** Whether closing now would stop work on the server. */
  onBusy?: (busy: boolean) => void;
  closeAsked?: boolean; onKeepInstalling?: () => void; onStop?: () => void;
}) {
  const bridge = window.ogb?.serverInstall;
  const [screen, setScreen] = useState<Screen>({ name: "form" });
  const [address, setAddress] = useState("");
  const [user, setUser] = useState("");
  const [email, setEmail] = useState("");
  const [method, setMethod] = useState<Method>("password");
  const [password, setPassword] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [keyFile, setKeyFile] = useState<{ name: string } | null>(null);
  const [agent, setAgent] = useState(false);
  const [agreed, setAgreed] = useState<Record<string, boolean>>({});
  const [codeSent, setCodeSent] = useState(false);
  const [linkLost, setLinkLost] = useState(false);
  const [mode, setMode] = useState<"own" | "create" | "command">("own");
  const [claimActive, setClaimActive] = useState(false);
  const [removed, setRemoved] = useState<"no" | "yes" | "failed">("no");
  const [prompt, setPrompt] = useState<{ instructions: string; prompts: { text: string; echo: boolean }[] } | null>(null);
  const [answers, setAnswers] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [starting, setStarting] = useState(false);
  /** The servers of the person's own, and the one that the new server is a clone for. */
  const [places, setPlaces] = useState<ClonePlace[]>([]);
  const [placeId, setPlaceId] = useState("");
  const old = places.find(place => place.id === placeId) ?? null;
  /** The person closed the sheet: it closes once the new server of a clone is taken back. */
  const closing = useRef(false);
  const done = useRef(onConnected);
  done.current = onConnected;
  const busy = screen.name === "working" || screen.name === "hostKey" || screen.name === "install" || claimActive;
  const busyChanged = useRef(onBusy);
  busyChanged.current = onBusy;
  useEffect(() => { busyChanged.current?.(busy); }, [busy]);

  useEffect(() => { void bridge?.info().then(info => setAgent(info.agent)).catch(() => {}); }, [bridge]);
  useEffect(() => { void bridge?.clonePlaces?.().then(setPlaces).catch(() => {}); }, [bridge]);
  useEffect(() => bridge?.onEvent((event: ServerInstallEvent) => {
    switch (event.type) {
      case "phase": setScreen(current => current.name === "install" && event.phase !== "handover" && event.phase !== "removing" ? current : { name: "working", phase: event.phase }); break;
      case "hostKey": setScreen({ name: "hostKey", host: event.host, fingerprint: event.fingerprint }); break;
      case "checks": setAgreed({}); setScreen({ name: "checks", items: event.items, ok: event.result === "ok" }); break;
      case "step": setCodeSent(false); setScreen(current => {
        const steps = current.name === "install" ? current.steps : [];
        return { name: "install", email: null, again: current.name === "install" && current.again,
          steps: [...steps.filter(step => step.id !== event.id), { id: event.id, state: event.state === "start" ? "now" : "done", sentence: event.sentence }] };
      }); break;
      case "askCode": setCode(""); setCodeSent(false); setScreen(current => ({ name: "install", steps: current.name === "install" ? current.steps : [], email: event.email, again: event.again === true })); break;
      case "link": setLinkLost(event.state === "lost"); break;
      case "askPrompt": setAnswers(event.prompts.map(() => "")); setPrompt({ instructions: event.instructions, prompts: event.prompts }); break;
      case "connected": if (event.address) setScreen({ name: "ready", address: event.address }); else done.current(); break;
      case "installed": closing.current = false; setPrompt(null); setAnswers([]); setLinkLost(false); setScreen({ name: "installed", address: event.address, sentence: event.sentence }); break;
      case "cancelled": if (closing.current) done.current(); setPrompt(null); setKeyFile(null); setScreen({ name: "form" }); break;
      case "failed": closing.current = false; setPrompt(null); setAnswers([]); setLinkLost(false); setRemoved("no"); setScreen({ name: "failed", reason: event.reason, step: event.step, sentence: event.sentence, source: event.source ?? null, server: event.server ?? null, address: event.address ?? null, left: event.left === true }); break;
      default: break;
    }
  }), [bridge]);
  useEffect(() => () => { void bridge?.cancel().catch(() => {}); }, [bridge]);
  if (!bridge) return null;

  const hasSecret = method === "password" ? Boolean(password) : method === "key" ? Boolean(keyFile) : true;
  const ready = Boolean(address.trim() && email.trim() && hasSecret);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || starting) return;
    const request = { address: address.trim(), user: user.trim(), email: email.trim(), method,
      ...(old ? { clone: old.id } : {}),
      ...(method === "password" ? { password } : {}),
      ...(method === "key" && passphrase ? { passphrase } : {}),
      ...(method !== "password" && adminPassword ? { sudoPassword: adminPassword } : {}) };
    setPassword(""); setAdminPassword(""); setPassphrase("");
    setStarting(true);
    setScreen({ name: "working", phase: "connecting" });
    try { await bridge.start(request); } catch { setScreen({ name: "failed", reason: "unreachable", step: null, sentence: null, source: null }); } finally { setStarting(false); }
  };
  const cancel = () => { void bridge.cancel().catch(() => {}); setKeyFile(null); if (!old) setScreen({ name: "form" }); };
  const stop = () => {
    if (!old) return onStop?.();
    closing.current = true;
    onKeepInstalling?.();
    cancel();
  };
  const sendCode = async (event: FormEvent) => {
    event.preventDefault();
    const digits = code.replace(/\D/g, "");
    if (digits.length !== 8) return;
    setCode("");
    setCodeSent(true);
    if (!await bridge.sendCode(digits).catch(() => false)) setCodeSent(false);
  };
  const pickKey = async () => { const picked = await bridge.pickKey().catch(() => null); if (picked) setKeyFile(picked); };

  const frame = "flex flex-col gap-4 px-[30px] pb-[26px] pt-7";
  const methods: Method[] = agent ? ["password", "key", "agent"] : ["password", "key"];

  const ask = mode === "command" ? "serverClaim.stopAsk" : "serverInstall.stopAsk";
  const stoppable = screen.name !== "working" || (screen.phase !== "handover" && screen.phase !== "removing");
  const stopAsk = closeAsked && busy && stoppable ? <div role="alertdialog" aria-labelledby="install-stop-title" data-install-stop-ask className="flex flex-col gap-3 rounded-[12px] border border-hairline bg-inset p-4">
    <p id="install-stop-title" className="text-[14px] font-medium text-ink">{t(`${ask}.title`)}</p>
    <p className="text-[13px] text-ink-secondary">{t(`${ask}.sub`, { app: productName() })}</p>
    <div className={ACTIONS}>
      <button type="button" data-install-stop-keep onClick={() => onKeepInstalling?.()} className="ui-button ui-button-primary ui-button-pill">{t(`${ask}.keep`)}</button>
      <button type="button" data-install-stop-confirm onClick={stop} className="ui-button ui-button-pill">{t(`${ask}.stop`)}</button>
    </div>
  </div> : null;
  const canCreate = Boolean(bridge.createPlans && bridge.create);
  const canClaim = Boolean(bridge.claimStart && bridge.onClaimEvent);
  const choices: ("own" | "command" | "create")[] = ["own"];
  if (canClaim) choices.push("command");
  if (canCreate) choices.push("create");
  const modes = choices.length > 1 && !old ? <fieldset data-install-mode className="flex flex-col gap-2 text-[13px] text-ink">
    <legend className="mb-1 font-medium">{t("serverCreate.which")}</legend>
    {choices.map(value => <label key={value} className="flex items-center gap-2">
      <input type="radio" name="install-mode" data-install-mode-choice={value} checked={mode === value} onChange={() => setMode(value)} />{t(CHOICE_KEY[value])}
    </label>)}
  </fieldset> : null;
  if (screen.name === "form" && mode === "command" && !old) return <CommandWay bridge={bridge} frame={frame} modes={modes} onBack={onBack} stopAsk={stopAsk} onActive={setClaimActive}
    onConnected={() => done.current()} onUseSsh={() => setMode("own")}
    onInstalled={(server) => { setClaimActive(false); setScreen({ name: "installed", ...server }); }}
    onFailed={(failure) => { setClaimActive(false); setScreen({ name: "failed", ...failure }); }} />;
  if (screen.name === "form" && mode === "create" && !old) return <div data-server-install="form" className={frame}>
    {onBack && <div><BackLink label={t("rail.back")} onClick={onBack} /></div>}
    <Heading title={t("serverInstall.title")} />
    {modes}
    <ServerCreateForm email={email} setEmail={setEmail} onStarted={() => setScreen({ name: "working", phase: "creating" })} />
  </div>;

  if (screen.name === "form") return <form data-server-install="form" onSubmit={(event) => void submit(event)} className={frame}>
    {onBack && <div><BackLink label={t("rail.back")} onClick={onBack} /></div>}
    <Heading title={t("serverInstall.title")} sub={old ? t("serverInstall.clone.lede", { app: productName(), name: old.name }) : t("serverInstall.lede", { app: productName() })} />
    <p data-install-requirements className="-mt-2 text-[12px] leading-4 text-ink-secondary">{t("serverInstall.requirements")}</p>
    {places.length > 0 && mode === "own" && <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverInstall.for")}
      <Select data-install-for value={placeId} onChange={(event) => setPlaceId(event.target.value)} className="w-full">
        <option value="">{t("serverInstall.for.new")}</option>
        {places.map(place => <option key={place.id} value={place.id}>{t("serverInstall.for.clone", { name: place.name })}</option>)}
      </Select>
    </label>}
    {modes}
    <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverInstall.address")}
      <input data-autofocus data-install-address value={address} onChange={(event) => setAddress(event.target.value)} placeholder={t("serverInstall.addressPlaceholder")} className={FIELD} autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} />
    </label>
    <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverInstall.user")}
      <input data-install-user value={user} onChange={(event) => setUser(event.target.value)} placeholder="root" className={FIELD} autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} />
    </label>
    <fieldset className="flex flex-col gap-2 text-[13px] text-ink">
      <legend className="mb-1 font-medium">{t("serverInstall.method")}</legend>
      {methods.map(value => <label key={value} className="flex items-center gap-2">
        <input type="radio" name="install-method" data-install-method={value} checked={method === value} onChange={() => setMethod(value)} />{t(METHOD_KEY[value])}
      </label>)}
    </fieldset>
    {method === "password" && <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverInstall.password")}
      <input data-install-password type="password" value={password} onChange={(event) => setPassword(event.target.value)} className={FIELD} autoComplete="off" />
    </label>}
    {method === "key" && <div className="flex flex-col gap-2 text-[13px] font-medium text-ink">
      <span>{t("serverInstall.keyFile")}</span>
      <div className="flex items-center gap-3">
        <button type="button" data-install-pick-key onClick={() => void pickKey()} className="ui-button ui-button-pill">{t("serverInstall.chooseKey")}</button>
        <span data-install-key-name className="min-w-0 truncate font-normal text-ink-secondary">{keyFile?.name ?? t("serverInstall.noKey")}</span>
      </div>
      <label className="flex flex-col gap-1.5">{t("serverInstall.passphrase")}
        <input data-install-passphrase type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} className={FIELD} autoComplete="off" />
      </label>
    </div>}
    {method !== "password" && <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverInstall.adminPassword")}
      <input data-install-admin-password type="password" value={adminPassword} onChange={(event) => setAdminPassword(event.target.value)} className={FIELD} autoComplete="off" />
    </label>}
    <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverInstall.email", { app: productName() })}
      <input data-install-email type="email" value={email} onChange={(event) => setEmail(event.target.value)} className={FIELD} autoCapitalize="none" autoComplete="off" />
    </label>
    <p className="text-[12px] leading-4 text-ink-secondary">{t("serverInstall.notSaved")}</p>
    <div><button type="submit" data-install-start disabled={!ready} className={PRIMARY_WIDE}>{t("serverInstall.connect")}</button></div>
  </form>;

  const head = <Heading title={t("serverInstall.title")} />;
  const answerPrompt = (event: FormEvent) => {
    event.preventDefault();
    void bridge.answerPrompt?.(answers);
    setAnswers([]);
    setPrompt(null);
  };
  const promptForm = prompt ? <form data-install-prompt onSubmit={answerPrompt} className="flex flex-col gap-3 rounded-[12px] border border-hairline bg-inset p-4">
    <p className="text-[14px] font-medium text-ink">{t("serverInstall.prompt.title")}</p>
    {prompt.instructions && <p className="whitespace-pre-line text-[13px] text-ink-secondary">{prompt.instructions}</p>}
    {prompt.prompts.map((item, index) => <label key={index} className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{item.text || t("serverInstall.prompt.answer")}
      <input data-install-prompt-answer data-autofocus={index === 0 ? "" : undefined} type={item.echo ? "text" : "password"} value={answers[index] ?? ""}
        onChange={(event) => setAnswers(current => current.map((answer, at) => (at === index ? event.target.value : answer)))} className={FIELD} autoComplete="one-time-code" spellCheck={false} />
    </label>)}
    <div className={ACTIONS}><button type="submit" data-install-prompt-send className="ui-button ui-button-primary ui-button-pill">{t("serverInstall.sendCode")}</button></div>
  </form> : null;
  if (screen.name === "working") return <div data-server-install="working" className={frame}>
    {head}
    {stopAsk}
    {promptForm}
    <p role="status" className="inline-flex items-center gap-2 text-[14px] text-ink-secondary"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t(PHASE_KEY[screen.phase] ?? "serverInstall.phase.connecting")}</p>
    {stoppable && <div className={ACTIONS}><button type="button" data-install-cancel onClick={cancel} className={LINK}>{t("serverInstall.cancel")}</button></div>}
  </div>;

  if (screen.name === "ready") return <div data-server-install="ready" className={frame}>
    <Heading title={t("serverInstall.clone.ready")} sub={t("serverInstall.clone.readySub", { name: old?.name ?? "" })} />
    <p className="break-words text-[13px] text-ink-secondary">{t("serverInstall.clone.address", { address: screen.address })}</p>
    <div className="flex flex-col gap-2">
      {old && <button type="button" data-install-open-old onClick={() => void openExternalLink(old.origin)} className={PRIMARY_WIDE}>{t("serverInstall.clone.open", { name: old.name })}</button>}
      <button type="button" data-install-close onClick={() => done.current()} className={QUIET_WIDE}>{t("common.close")}</button>
    </div>
  </div>;

  if (screen.name === "installed") return <div data-server-install="installed" className={frame}>
    <Heading title={t("serverInstall.installed.title")} sub={t("serverInstall.installed.sub")} />
    <Details open sentences={screen.sentence ? [screen.sentence] : []} />
    <div className="flex flex-col gap-2">
      <button type="button" data-install-email-sign-in onClick={() => void openExternalLink(`${screen.address}/pair`)} className={PRIMARY_WIDE}>{t("connect.emailSignIn")}</button>
      <button type="button" data-install-close onClick={() => done.current()} className={QUIET_WIDE}>{t("common.close")}</button>
    </div>
  </div>;

  if (screen.name === "hostKey") return <div data-server-install="host-key" className={frame}>
    {stopAsk}
    {promptForm}
    <Heading title={t("serverInstall.hostKey.title")} sub={t("serverInstall.hostKey.sub", { host: screen.host })} />
    <code data-install-fingerprint className="break-all rounded-md bg-inset px-2 py-1.5 font-mono text-[12px] text-ink">{screen.fingerprint}</code>
    <div className="flex flex-col gap-2">
      <button type="button" data-install-accept onClick={() => void bridge.acceptHostKey()} className={PRIMARY_WIDE}>{t("serverInstall.hostKey.accept")}</button>
      <button type="button" data-install-decline onClick={() => void bridge.rejectHostKey()} className={QUIET_WIDE}>{t("serverInstall.hostKey.decline")}</button>
    </div>
  </div>;

  if (screen.name === "checks") {
    const fixes = [...new Set(screen.items.filter(item => item.level === "fix").map(item => item.id))];
    const offered = fixes.filter(id => Object.hasOwn(OFFERS, id));
    const canGoOn = screen.ok || (offered.length === fixes.length && offered.every(id => agreed[id]));
    return <div data-server-install="checks" className={frame}>
      <Heading title={t(screen.ok ? "serverInstall.checks.ok" : "serverInstall.checks.fix")} sub={screen.ok ? undefined : t(offered.length === fixes.length ? "serverInstall.checks.offerSub" : "serverInstall.checks.fixSub")} />
      <Checklist label={t("serverInstall.checks.label")} items={checkRows(screen.items)} />
      {offered.length > 0 && <div className="flex flex-col gap-2">{offered.map(id => <label key={id} className="flex items-center gap-2 text-[13px] text-ink">
        <input type="checkbox" data-install-offer={id} data-install-docker={id === "docker-install" ? "" : undefined} checked={agreed[id] === true}
          onChange={(event) => setAgreed(current => ({ ...current, [id]: event.target.checked }))} />{t(OFFERS[id]!)}
      </label>)}</div>}
      <div className="flex flex-col gap-2">
        <button type="button" data-install-run disabled={!canGoOn}
          onClick={() => void bridge.install({ installDocker: agreed["docker-install"] === true, installApparmor: agreed["apparmor-install"] === true, allowUntestedOs: agreed.os === true })} className={PRIMARY_WIDE}>{t("serverInstall.install")}</button>
        <button type="button" data-install-recheck onClick={() => void bridge.check()} className={QUIET_WIDE}>{t("serverInstall.checkAgain")}</button>
      </div>
    </div>;
  }

  if (screen.name === "install") return <div data-server-install="install" className={frame}>
    {head}
    {stopAsk}
    {promptForm}
    {linkLost && <p role="status" data-install-link-lost className="inline-flex items-center gap-2 text-[13px] text-ink-secondary"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t("serverInstall.linkLost")}</p>}
    <Checklist label={t("serverInstall.progress")} items={screen.steps.map((step, index) => ({ key: `${index}-${step.id}`, state: step.state, title: stepLabel(step.id) }))} />
    <Details sentences={screen.steps.map(step => step.sentence).filter((sentence): sentence is string => Boolean(sentence))} />
    {screen.email && <form data-install-code-form onSubmit={(event) => void sendCode(event)} className="flex flex-col gap-2">
      {screen.again && <p role="alert" data-install-code-again className="text-[13px] text-danger">{t("serverInstall.codeAgain")}</p>}
      <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverInstall.code", { email: screen.email })}
        <input data-autofocus data-install-code inputMode="numeric" value={code} onChange={(event) => setCode(event.target.value)} placeholder="12345678" className={FIELD} autoComplete="off" />
      </label>
      <button type="submit" disabled={codeSent || code.replace(/\D/g, "").length !== 8} className={PRIMARY_WIDE}>
        {codeSent ? <span role="status" data-install-code-sending className="inline-flex items-center gap-2"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t("serverInstall.codeSending")}</span> : t("serverInstall.sendCode")}
      </button>
    </form>}
    <div className={ACTIONS}><button type="button" data-install-cancel onClick={cancel} className={LINK}>{t("serverInstall.cancel")}</button></div>
  </div>;

  return <div data-server-install="failed" className={frame}>
    {head}
    <p role="alert" data-install-problem className="text-[13px] text-danger">{t(FAILURE_KEY[screen.reason] ?? "serverInstall.fail.installer")}</p>
    {screen.reason === "auth" && (user.trim() || "root") === "root" && <p data-install-root-hint className="text-[13px] text-ink-secondary">{t("serverInstall.rootHint")}</p>}
    {screen.reason === "pairFailed" && <>
      <p data-install-pair-help className="text-[13px] text-ink-secondary">{t("serverInstall.pairCommand")}</p>
      <code data-install-pair-command className="select-text break-all rounded-md bg-inset px-2 py-1.5 font-mono text-[12px] text-ink">{PAIR_COMMAND}</code>
    </>}
    {screen.reason === "clone.refused" && <>
      <p data-install-clone-by-hand className="break-words text-[13px] text-ink-secondary">{t("serverInstall.clone.byHand", { address: screen.address ?? "" })}</p>
      <code className="select-text break-all rounded-md bg-inset px-2 py-1.5 font-mono text-[12px] text-ink">{PAIR_COMMAND}</code>
    </>}
    {screen.left && <>
      <p data-install-left className="text-[13px] text-ink-secondary">{t("serverInstall.clone.leftOver")}</p>
      <code className="select-text break-all rounded-md bg-inset px-2 py-1.5 font-mono text-[12px] text-ink">{REMOVE_COMMAND}</code>
    </>}
    {screen.reason === "keyOldFormat" && keyFile && <code data-install-key-convert className="break-all rounded-md bg-inset px-2 py-1.5 font-mono text-[12px] text-ink">{`ssh-keygen -p -f ${shellWord(keyFile.name)}`}</code>}
    {screen.step && own(STEP_KEY, screen.step) && <p data-install-failed-step className="text-[13px] text-ink-secondary">{t("serverInstall.failedStep", { step: stepLabel(screen.step) })}</p>}
    <Details sentences={screen.sentence ? [screen.sentence] : []} />
    {screen.reason === "hostKeyChanged" && screen.source === "saved" && <>
      <p data-install-rebuilt-warning className="text-[13px] text-ink-secondary">{t("serverInstall.rebuiltWarning")}</p>
      <button type="button" data-install-rebuilt onClick={() => void bridge.forgetHost()} className={QUIET_WIDE}>{t("serverInstall.rebuilt")}</button>
    </>}
    {screen.server && removed !== "yes" && <div data-install-server-left className="flex flex-col gap-2">
      <p className="text-[13px] text-ink-secondary">{t("serverCreate.serverLeft", { server: screen.server })}</p>
      {removed === "failed" && <p role="alert" className="text-[13px] text-danger">{t("serverCreate.removeFailed")}</p>}
      <button type="button" data-install-remove-server onClick={() => void bridge.removeServer?.().then(done => setRemoved(done ? "yes" : "failed")).catch(() => setRemoved("failed"))} className={QUIET_WIDE}>{t("serverCreate.remove")}</button>
    </div>}
    {screen.server && removed === "yes" && <p data-install-server-removed className="text-[13px] text-ink-secondary">{t("serverCreate.removed", { server: screen.server })}</p>}
    {screen.reason === "hostKeyChanged" && (screen.source === "system" || screen.source === "both") && <p data-install-system-list className="text-[13px] text-ink-secondary">{t("serverInstall.systemList")}</p>}
    <button type="button" data-install-retry onClick={() => { setKeyFile(null); setScreen({ name: "form" }); }} className={PRIMARY_WIDE}>{t("serverInstall.retry")}</button>
  </div>;
}
