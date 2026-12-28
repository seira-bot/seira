// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { ServerClaimEvent, ServerClaimStart, ServerInstallEvent } from "@/types/ogb";
import { ServerInstallSheet } from "./ServerInstallSheet";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
let emit: (event: ServerInstallEvent) => void = () => {};
const start = vi.fn(async (_request: unknown) => true);
const sendCode = vi.fn(async (_code: string) => true);
const accept = vi.fn(async () => true);
const install = vi.fn(async (_options: unknown) => true);
const cancel = vi.fn(async () => true);
const connected = vi.fn();

const set = (selector: string, value: string) => {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const screenName = () => document.querySelector("[data-server-install]")?.getAttribute("data-server-install");

beforeEach(async () => {
  setLocale("en");
  vi.clearAllMocks();
  Object.assign(window, { ogb: { serverInstall: { info: async () => ({ agent: false }), pickKey: async () => ({ name: "id_ed25519" }), start, acceptHostKey: accept,
    rejectHostKey: vi.fn(async () => true), check: vi.fn(async () => true), install, sendCode, cancel,
    onEvent: (callback: (event: ServerInstallEvent) => void) => { emit = callback; return () => {}; } } } });
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(ServerInstallSheet, { onBack: null, onConnected: connected })); });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.innerHTML = ""; });

const fill = async () => {
  await act(async () => { set("[data-install-address]", "203.0.113.9"); set("[data-install-password]", "hunter2"); set("[data-install-email]", "me@example.com"); });
  await act(async () => { document.querySelector<HTMLFormElement>("[data-server-install=form]")!.requestSubmit(); });
};

it("the form sends the sign-in once and clears its secret at once", async () => {
  expect(document.querySelector<HTMLInputElement>("[data-install-user]")!.value).toBe("");
  expect(document.querySelector<HTMLInputElement>("[data-install-user]")!.placeholder).toBe("root");
  await fill();
  expect(start).toHaveBeenCalledTimes(1);
  expect(start.mock.calls[0]![0]).toMatchObject({ address: "203.0.113.9", user: "", method: "password", password: "hunter2", email: "me@example.com" });
  expect(document.body.innerHTML).not.toContain("hunter2");
  await act(async () => { cancel.mockClear(); document.querySelector<HTMLButtonElement>("[data-install-cancel]")!.click(); });
  expect(document.querySelector<HTMLInputElement>("[data-install-password]")!.value).toBe("");
});

it("a server for a clone goes to the old one: the sheet names it, sends its id and opens it in a browser", async () => {
  const openExternal = vi.fn(async () => {});
  Object.assign(window.ogb!, { openExternal });
  Object.assign(window.ogb!.serverInstall!, { clonePlaces: async () => [{ id: "old", name: "Office", origin: "https://old.example.test" }], claimStart: vi.fn(), onClaimEvent: () => () => {} });
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { root.render(createElement(ServerInstallSheet, { onBack: null, onConnected: connected })); });
  expect(document.querySelector("[data-install-mode]")).not.toBeNull();
  await act(async () => { const choice = document.querySelector<HTMLSelectElement>("[data-install-for]")!; choice.value = "old"; choice.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(document.querySelector("[data-install-mode]"), "only over SSH").toBeNull();
  expect(document.body.textContent).toContain("Until then, Office works as before.");
  await fill();
  expect(start.mock.calls[0]![0]).toMatchObject({ clone: "old" });
  cancel.mockClear();
  await act(async () => { emit({ type: "step", id: "image", state: "start", sentence: null }); });
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-cancel]")!.click(); });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(screenName(), "it waits until the new server is clean").toBe("install");
  for (const phase of ["removing", "handover"] as const) {
    await act(async () => { emit({ type: "phase", phase }); });
    expect(screenName()).toBe("working");
    expect(document.querySelector("[data-install-cancel]")).toBeNull();
  }
  await act(async () => { emit({ type: "failed", reason: "dropped", step: null, sentence: null, left: true }); });
  expect(document.querySelector("[data-install-left]")).not.toBeNull();
  await act(async () => { emit({ type: "failed", reason: "clone.refused", step: "pair", sentence: "It is too old.", address: "https://new.example.test" }); });
  expect(document.querySelector("[data-install-clone-by-hand]")!.textContent).toContain("https://new.example.test");
  expect(document.body.textContent).toContain("It is too old.");
  await act(async () => { emit({ type: "connected", address: "https://new.example.test" }); });
  expect(screenName()).toBe("ready");
  expect(connected).not.toHaveBeenCalled();
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-open-old]")!.click(); });
  expect(openExternal).toHaveBeenCalledWith("https://old.example.test");
});

it("closing the sheet of a clone waits until the new server is taken back, and stays when some of it is left", async () => {
  Object.assign(window.ogb!.serverInstall!, { clonePlaces: async () => [{ id: "old", name: "Office", origin: "https://old.example.test" }] });
  const stopped = vi.fn(), sheet = (closeAsked: boolean) => createElement(ServerInstallSheet, { onBack: null, onConnected: connected, onStop: stopped, onKeepInstalling: () => {}, closeAsked });
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { root.render(sheet(false)); });
  await act(async () => { const choice = document.querySelector<HTMLSelectElement>("[data-install-for]")!; choice.value = "old"; choice.dispatchEvent(new Event("change", { bubbles: true })); });
  await fill();
  const close = async () => {
    cancel.mockClear();
    await act(async () => { emit({ type: "step", id: "image", state: "start", sentence: null }); root.render(sheet(true)); });
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-stop-confirm]")!.click(); });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stopped).not.toHaveBeenCalled();
    expect(connected).not.toHaveBeenCalled();
  };
  await close();
  await act(async () => { emit({ type: "failed", reason: "clone.left", step: null, sentence: null, left: true }); });
  expect(document.querySelector("[data-install-left]")).not.toBeNull();
  await close();
  await act(async () => { emit({ type: "phase", phase: "handover" }); });
  expect(document.querySelector("[data-install-stop-ask]"), "nothing can be stopped any more").toBeNull();
  await act(async () => { emit({ type: "cancelled" }); });
  expect(connected).toHaveBeenCalledTimes(1);
});

it("an unknown server shows its fingerprint and waits for the person", async () => {
  await fill();
  await act(async () => { emit({ type: "hostKey", host: "203.0.113.9", port: 22, fingerprint: "SHA256:abc" }); });
  expect(screenName()).toBe("host-key");
  expect(document.querySelector("[data-install-fingerprint]")!.textContent).toBe("SHA256:abc");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-accept]")!.click(); });
  expect(accept).toHaveBeenCalledTimes(1);
});

it("a check that needs a fix blocks Install until the person allows Docker, and Check again stays", async () => {
  await fill();
  await act(async () => { emit({ type: "checks", result: "fix", items: [{ id: "docker-install", level: "fix", sentence: "Run: apt install docker.io" }, { id: "disk", level: "ok", sentence: "There is enough space." }] }); });
  const run = document.querySelector<HTMLButtonElement>("[data-install-run]")!;
  expect(run.disabled).toBe(true);
  await act(async () => { document.querySelector<HTMLInputElement>("[data-install-docker]")!.click(); });
  expect(run.disabled).toBe(false);
  await act(async () => { run.click(); });
  expect(install).toHaveBeenCalledWith({ installDocker: true, installApparmor: false, allowUntestedOs: false });
  expect(document.querySelector("[data-install-recheck]")).not.toBeNull();
});

it("each fix the app can make asks its own agreement, and Install sends only what was agreed", async () => {
  await fill();
  await act(async () => { emit({ type: "checks", result: "fix", items: [{ id: "os", level: "fix", sentence: "This server runs Rocky Linux 9." }, { id: "apparmor-install", level: "fix", sentence: "AppArmor's tools are missing." }] }); });
  const run = document.querySelector<HTMLButtonElement>("[data-install-run]")!;
  expect(document.querySelector("[data-server-install=checks]")!.textContent).toContain("Tick each item to agree");
  await act(async () => { document.querySelector<HTMLInputElement>("[data-install-offer=os]")!.click(); });
  expect(run.disabled).toBe(true);
  await act(async () => { document.querySelector<HTMLInputElement>("[data-install-offer=apparmor-install]")!.click(); });
  expect(run.disabled).toBe(false);
  await act(async () => { run.click(); });
  expect(install).toHaveBeenCalledWith({ installDocker: false, installApparmor: true, allowUntestedOs: true });
});

it("a fix the app cannot make keeps Install off and offers nothing", async () => {
  await fill();
  await act(async () => { emit({ type: "checks", result: "fix", items: [{ id: "disk", level: "fix", sentence: "Free 11 GB." }, { id: "apparmor-install", level: "fix", sentence: "AppArmor's tools are missing." }] }); });
  expect(document.querySelector<HTMLButtonElement>("[data-install-run]")!.disabled).toBe(true);
  expect(document.querySelector("[data-server-install=checks]")!.textContent).toContain("Fix the items marked below");
  await act(async () => { document.querySelector<HTMLInputElement>("[data-install-offer=apparmor-install]")!.click(); });
  expect(document.querySelector<HTMLButtonElement>("[data-install-run]")!.disabled).toBe(true);
});

it("the emailed code is asked inline, sent once as eight digits and cleared", async () => {
  await fill();
  await act(async () => { emit({ type: "step", id: "download", state: "start", sentence: "Downloading" }); emit({ type: "askCode", email: "me@example.com" }); });
  expect(screenName()).toBe("install");
  await act(async () => { set("[data-install-code]", "1234 5678"); });
  await act(async () => { document.querySelector<HTMLFormElement>("[data-install-code-form]")!.requestSubmit(); });
  expect(sendCode).toHaveBeenCalledWith("12345678");
  expect(document.querySelector<HTMLInputElement>("[data-install-code]")!.value).toBe("");
});

it("a failure says what happened in plain words and Try again returns to an empty secret", async () => {
  await fill();
  await act(async () => { emit({ type: "failed", reason: "auth", step: null, sentence: null }); });
  expect(document.querySelector("[data-install-problem]")!.textContent).toBe("The server did not accept that sign-in.");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-retry]")!.click(); });
  expect(document.querySelector<HTMLInputElement>("[data-install-password]")!.value).toBe("");
  expect(document.querySelector<HTMLInputElement>("[data-install-address]")!.value).toBe("203.0.113.9");
});

const failKey = async (name: string) => {
  window.ogb!.serverInstall!.pickKey = async () => ({ name });
  await act(async () => { document.querySelector<HTMLInputElement>("[data-install-method=key]")!.click(); });
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-pick-key]")!.click(); });
  await act(async () => { set("[data-install-address]", "203.0.113.9"); set("[data-install-email]", "me@example.com"); });
  await act(async () => { document.querySelector<HTMLFormElement>("[data-server-install=form]")!.requestSubmit(); });
  await act(async () => { emit({ type: "failed", reason: "keyOldFormat", step: null, sentence: null }); });
};

it("a key with old protection shows the command that updates it, with the key file name", async () => {
  await failKey("id_rsa");
  expect(document.querySelector("[data-install-problem]")!.textContent).toBe("That key uses an old kind of password protection. Run this command on your computer to update the key, then choose it again.");
  expect(document.querySelector("[data-install-key-convert]")!.textContent).toBe("ssh-keygen -p -f id_rsa");
});

it("the update command quotes a key file name that a shell would split", async () => {
  await failKey("old key's.pem");
  expect(document.querySelector("[data-install-key-convert]")!.textContent).toBe("ssh-keygen -p -f 'old key'\\''s.pem'");
});

it("connected closes the sheet", async () => {
  await fill();
  await act(async () => { emit({ type: "connected" }); });
  expect(connected).toHaveBeenCalledTimes(1);
});

it("a repeat ask clears the code field and says the code did not work", async () => {
  await fill();
  await act(async () => { emit({ type: "askCode", email: "me@example.com" }); });
  expect(document.querySelector("[data-install-code-again]")).toBeNull();
  await act(async () => { set("[data-install-code]", "00000000"); });
  await act(async () => { emit({ type: "askCode", email: "me@example.com", again: true }); });
  expect(document.querySelector<HTMLInputElement>("[data-install-code]")!.value).toBe("");
  expect(document.querySelector("[data-install-code-again]")!.textContent).toBe("That code did not work. Check the newest email and try again.");
});

it("a changed identity from the app's own list offers a guarded recovery; one from the computer's list offers none", async () => {
  const forget = vi.fn(async () => true);
  (window as { ogb: { serverInstall: { forgetHost?: unknown } } }).ogb.serverInstall.forgetHost = forget;
  await fill();
  await act(async () => { emit({ type: "failed", reason: "hostKeyChanged", step: null, sentence: null, source: "saved" }); });
  expect(document.querySelector("[data-install-rebuilt-warning]")!.textContent).toBe("Only do this if you reinstalled or rebuilt this server. Otherwise someone may be between you and it.");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-rebuilt]")!.click(); });
  expect(forget).toHaveBeenCalledTimes(1);
  await act(async () => { emit({ type: "failed", reason: "hostKeyChanged", step: null, sentence: null, source: "system" }); });
  expect(document.querySelector("[data-install-rebuilt]")).toBeNull();
  expect(document.querySelector("[data-install-system-list]")!.textContent).toBe("This computer's own list of known servers still has the old identity. Remove it there, then try again.");
});

it("checks and steps show plain labels, never an id, and the installer's own words only where something needs a look", async () => {
  await fill();
  await act(async () => { emit({ type: "checks", result: "ok", items: [{ id: "os", level: "ok", sentence: "Debian 12 via /etc/os-release" }, { id: "os", level: "ok", sentence: "second" }, { id: "weird", level: "ok", sentence: "x" }] }); });
  const root = document.querySelector("[data-server-install=checks]")!;
  expect(root.querySelectorAll("li")[0]!.textContent).toContain("Operating system");
  expect(root.querySelectorAll("li")[1]!.textContent).toContain("Another check");
  expect(root.textContent).not.toContain("weird");
  expect(root.textContent).not.toContain("/etc/os-release");
  await act(async () => { emit({ type: "step", id: "image", state: "start", sentence: null }); emit({ type: "step", id: "nope", state: "start", sentence: null }); });
  const steps = document.querySelector("[data-server-install=install]")!.textContent!;
  expect(steps).toContain("Downloading the app");
  expect(steps).toContain("Working on your server");
  expect(steps).not.toContain("nope");
  await act(async () => { emit({ type: "failed", reason: "installer", step: "image", sentence: "docker pull failed", source: undefined }); });
  expect(document.querySelector("[data-install-failed-step]")!.textContent).toBe("It stopped at: Downloading the app.");
  expect(document.querySelector("[data-install-details]")!.textContent).toContain("docker pull failed");
});

it("the check list shows one row per check, fixes first, with the installer's words under a row that needs a look", async () => {
  await fill();
  const items = [["os", "ok"], ["arch", "ok"], ["memory", "ok"], ["memory", "note"], ["docker-install", "fix"], ["clock", "ok"], ["clock", "note"]] as const;
  await act(async () => { emit({ type: "checks", result: "fix", items: items.map(([id, level]) => ({ id, level, sentence: `${id} ${level}` })) }); });
  const rows = Array.from(document.querySelectorAll("[data-server-install=checks] li"));
  expect(rows).toHaveLength(5);
  ["Docker is not installed", "Operating system", "Processor type", "Memory", "Server clock"].forEach((label, index) => expect(rows[index]!.textContent).toContain(label));
  expect(rows.map((li) => li.getAttribute("data-state"))).toEqual(["fix", "done", "done", "note", "note"]);
  expect(rows[0]!.textContent).toContain("docker-install fix");
  expect(rows[3]!.textContent).toContain("memory note");
  expect(rows[3]!.textContent).not.toContain("memory ok");
  expect(rows[1]!.textContent).not.toContain("os ok");
});

it("closing while it installs asks first; Keep installing stays and Stop closes", async () => {
  const stop = vi.fn(), keep = vi.fn(), busy = vi.fn();
  await act(async () => { root.render(createElement(ServerInstallSheet, { onBack: null, onConnected: connected, onBusy: busy, closeAsked: true, onKeepInstalling: keep, onStop: stop })); });
  expect(document.querySelector("[data-install-stop-ask]")).toBeNull();
  await fill();
  await act(async () => { emit({ type: "step", id: "image", state: "start", sentence: null }); });
  expect(busy).toHaveBeenLastCalledWith(true);
  expect(document.querySelector("[data-install-stop-ask]")!.textContent).toContain("Stop the installation?");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-stop-keep]")!.click(); });
  expect(keep).toHaveBeenCalledTimes(1);
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-stop-confirm]")!.click(); });
  expect(stop).toHaveBeenCalledTimes(1);
  await act(async () => { emit({ type: "failed", reason: "installer", step: "image", sentence: null }); });
  expect(busy).toHaveBeenLastCalledWith(false);
});

it("the code button shows it is checking until the next answer", async () => {
  await fill();
  await act(async () => { emit({ type: "askCode", email: "me@example.com" }); });
  await act(async () => { set("[data-install-code]", "12345678"); });
  await act(async () => { document.querySelector<HTMLFormElement>("[data-install-code-form]")!.requestSubmit(); });
  expect(document.querySelector("[data-install-code-sending]")!.textContent).toBe("Checking the code");
  await act(async () => { emit({ type: "askCode", email: "me@example.com", again: true }); });
  expect(document.querySelector("[data-install-code-sending]")).toBeNull();
});

it("a refused root sign-in suggests another user, and a failed link shows the command that makes a new one", async () => {
  await fill();
  await act(async () => { emit({ type: "failed", reason: "auth", step: null, sentence: null }); });
  expect(document.querySelector("[data-install-root-hint]")!.textContent).toContain("do not let root sign in with a password");
  await act(async () => { emit({ type: "failed", reason: "pairFailed", step: "pair", sentence: null }); });
  expect(document.querySelector("[data-install-root-hint]")).toBeNull();
  expect(document.querySelector("[data-install-pair-help]")).not.toBeNull();
  expect(document.body.textContent).toContain("cd /opt/seira && sudo docker compose exec seira seira pair");
});

const PAGE = "https://c-0123456789abcdef0123456789abcdef.seira.run";
const SAID = `To sign in as the first admin, open ${PAGE}/pair and sign in with an emailed code as: me@example.com`;
const expectInstalled = async () => {
  const openExternal = vi.fn(async () => {});
  Object.assign(window.ogb!, { openExternal });
  expect(screenName()).toBe("installed");
  expect(document.body.textContent).toContain(t("serverInstall.installed.title"));
  expect(document.body.textContent).not.toContain("seira pair");
  expect(document.querySelector("[role=alert], [data-install-failed-step], [data-install-retry]")).toBeNull();
  expect(document.querySelector("[data-install-details][open]")!.textContent).toContain(SAID);
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-email-sign-in]")!.click(); });
  expect(openExternal).toHaveBeenCalledWith(`${PAGE}/pair`);
  expect(connected).not.toHaveBeenCalled();
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-close]")!.click(); });
  expect(connected).toHaveBeenCalledTimes(1);
};

it("an install without a link says it is installed and opens the server's email sign-in", async () => {
  await fill();
  await act(async () => { emit({ type: "step", id: "pair", state: "fail", sentence: SAID }); });
  await act(async () => { emit({ type: "installed", address: PAGE, sentence: SAID }); });
  await expectInstalled();
});

it("a Mac or a server without Linux is named in plain words", async () => {
  await fill();
  await act(async () => { emit({ type: "failed", reason: "macServer", step: null, sentence: null }); });
  expect(document.querySelector("[data-install-problem]")!.textContent).toBe("This is a Mac. To use a Mac, install the Seira desktop app on it instead.");
  await act(async () => { emit({ type: "failed", reason: "notLinux", step: null, sentence: null }); });
  expect(document.querySelector("[data-install-problem]")!.textContent).toContain("This server does not run Linux.");
});

it("a dropped link says the install keeps going until the link is back", async () => {
  await fill();
  await act(async () => { emit({ type: "step", id: "image", state: "start", sentence: null }); emit({ type: "link", state: "lost" }); });
  expect(document.querySelector("[data-install-link-lost]")!.textContent).toBe("The connection to your server dropped. The installation keeps going there while Seira connects again.");
  await act(async () => { emit({ type: "link", state: "back" }); });
  expect(document.querySelector("[data-install-link-lost]")).toBeNull();
});

it("a second sign-in step from the server is asked inline and answered once", async () => {
  const answer = vi.fn(async (_answers: string[]) => true);
  (window as { ogb: { serverInstall: { answerPrompt?: unknown } } }).ogb.serverInstall.answerPrompt = answer;
  await fill();
  await act(async () => { emit({ type: "askPrompt", instructions: "", prompts: [{ text: "Verification code:", echo: true }] }); });
  const field = document.querySelector<HTMLInputElement>("[data-install-prompt-answer]")!;
  expect(field.type).toBe("text");
  expect(document.querySelector("[data-install-prompt]")!.textContent).toContain("Verification code:");
  await act(async () => { set("[data-install-prompt-answer]", "123456"); });
  await act(async () => { document.querySelector<HTMLFormElement>("[data-install-prompt]")!.requestSubmit(); });
  expect(answer).toHaveBeenCalledWith(["123456"]);
  expect(document.querySelector("[data-install-prompt]")).toBeNull();
});

it("Create a server for me sends the token once, shows the plans of the chosen location, and creates the chosen one", async () => {
  const createPlans = vi.fn(async (_token: string) => ({
    locations: [{ name: "fsn1", city: "Falkenstein", country: "DE" }, { name: "ash", city: "Ashburn", country: "US" }],
    plans: [{ name: "cax11", cores: 2, memory: 4, disk: 40, architecture: "arm" as const, prices: { fsn1: "4.4900" } },
      { name: "cx23", cores: 2, memory: 4, disk: 40, architecture: "x86" as const, prices: { fsn1: "4.9900", ash: "5.9900" } }],
  }));
  const create = vi.fn(async (_request: unknown) => true);
  Object.assign(window.ogb!.serverInstall!, { createPlans, create, removeServer: vi.fn(async () => true) });
  await act(async () => { root.render(createElement(ServerInstallSheet, { onBack: null, onConnected: connected, key: "create" })); });
  await act(async () => { document.querySelector<HTMLInputElement>("[data-install-mode-choice=create]")!.click(); });
  await act(async () => { set("[data-create-token]", "secret-token"); });
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-create-load]")!.click(); });
  expect(createPlans).toHaveBeenCalledWith("secret-token");
  expect(document.body.innerHTML).not.toContain("secret-token");
  expect(Array.from(document.querySelectorAll("[data-create-plan]")).map((input) => input.getAttribute("data-create-plan"))).toEqual(["cax11", "cx23"]);
  expect(document.querySelector("[data-server-create]")!.textContent).toContain("€4.49 a month, ARM processor");
  await act(async () => { document.querySelector<HTMLInputElement>("[data-create-location=ash]")!.click(); });
  expect(Array.from(document.querySelectorAll("[data-create-plan]")).map((input) => input.getAttribute("data-create-plan"))).toEqual(["cx23"]);
  await act(async () => { set("[data-create-email]", "me@example.com"); });
  await act(async () => { document.querySelector<HTMLFormElement>("[data-server-create]")!.requestSubmit(); });
  expect(create).toHaveBeenCalledWith({ plan: "cx23", location: "ash", email: "me@example.com" });
  expect(screenName()).toBe("working");
  expect(document.body.textContent).toContain("Creating your server at Hetzner");
});

it("a failure after the server was made names it and can delete it", async () => {
  const removeServer = vi.fn(async () => true);
  Object.assign(window.ogb!.serverInstall!, { removeServer });
  await fill();
  await act(async () => { emit({ type: "failed", reason: "create.bootTimeout", step: null, sentence: null, server: "seira-abc123" }); });
  expect(document.querySelector("[data-install-problem]")!.textContent).toBe("Your new server did not start in time.");
  expect(document.querySelector("[data-install-server-left]")!.textContent).toContain("seira-abc123");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-remove-server]")!.click(); });
  expect(removeServer).toHaveBeenCalledTimes(1);
  expect(document.querySelector("[data-install-server-removed]")!.textContent).toBe("The server seira-abc123 was deleted.");
});

const COMMAND = `curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/main/deploy/install.sh | sudo sh -s -- --tunnel --claim sic_${"a".repeat(43)}`;
let emitClaim: (event: ServerClaimEvent) => void = () => {};
const claimCancel = vi.fn(async () => true);
const openClaim = async (result: ServerClaimStart = { ok: true, command: COMMAND, expiresAt: 1 }, closeAsked = false) => {
  const claimStart = vi.fn(async () => result);
  Object.assign(window.ogb!.serverInstall!, { claimStart, claimCancel, onClaimEvent: (callback: (event: ServerClaimEvent) => void) => { emitClaim = callback; return () => {}; } });
  await act(async () => { root.render(createElement(ServerInstallSheet, { onBack: null, onConnected: connected, closeAsked, key: `claim-${Math.random()}` })); });
  await act(async () => { document.querySelector<HTMLInputElement>("[data-install-mode-choice=command]")!.click(); });
  return claimStart;
};

it("Paste one command makes a claim, shows the command and copies it", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const claimStart = await openClaim();
  expect(claimStart).toHaveBeenCalledTimes(1);
  expect(document.querySelector("[data-install-command]")!.textContent).toBe(COMMAND);
  expect(document.querySelector("[data-server-install]")!.textContent).toContain("works for 30 minutes");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-copy]")!.click(); });
  expect(writeText).toHaveBeenCalledWith(COMMAND);
  expect(document.querySelector("[data-install-copy]")!.textContent).toBe("Copied");
});

it("while the claim is open the sheet shows the same checklist and connects when the server is added", async () => {
  await openClaim();
  expect(document.body.textContent).toContain("Waiting for the command to run on your server");
  await act(async () => {
    emitClaim({ type: "claimStatus", status: "signed_in" });
    emitClaim({ type: "check", id: "docker", level: "ok", sentence: "Docker is running." });
    emitClaim({ type: "checks", result: "ok", items: [{ id: "docker", level: "ok", sentence: "Docker is running." }] });
  });
  expect(document.querySelector("[data-install-command]")).toBeNull();
  expect(document.querySelector("[data-server-install=command]")!.textContent).toContain(t("serverInstall.check.docker"));
  await act(async () => { emitClaim({ type: "step", id: "image", state: "start", sentence: null }); });
  expect(document.querySelector("[data-server-install=command]")!.textContent).toContain(t("serverInstall.step.image"));
  expect(connected).not.toHaveBeenCalled();
  await act(async () => { emitClaim({ type: "connected" }); });
  expect(connected).toHaveBeenCalledTimes(1);
});

it("an installer failure from the server shows the failure screen", async () => {
  await openClaim();
  await act(async () => { emitClaim({ type: "failed", reason: "installer", step: "image", sentence: "The image could not be pulled." }); });
  expect(screenName()).toBe("failed");
  expect(document.querySelector("[data-install-problem]")!.textContent).toBe("The installation did not finish.");
});

it("a pasted command that installs without a link shows the same end", async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await openClaim();
  await act(async () => { emitClaim({ type: "installed", address: PAGE, sentence: SAID }); });
  await expectInstalled();
});

it("closing while a claim is open does not say the installation stops", async () => {
  await openClaim(undefined, true);
  const ask = document.querySelector("[data-install-stop-ask]")!.textContent;
  expect(ask).toContain("Stop following the installation?");
  expect(ask).toContain("the installation goes on");
  expect(ask).not.toContain("Stop the installation?");
});

it("closing the sheet or going back revokes the open claim", async () => {
  await openClaim();
  claimCancel.mockClear();
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-cancel]")!.click(); });
  expect(claimCancel).toHaveBeenCalledTimes(1);
  claimCancel.mockClear();
  await openClaim();
  claimCancel.mockClear();
  await act(async () => root.unmount());
  expect(claimCancel).toHaveBeenCalledTimes(1);
  root = createRoot(host);
});

it("a person who is not signed in gets one sentence and the sign-in action instead of a command", async () => {
  const begin = vi.fn(async () => ({}));
  Object.assign(window.ogb!, { cloudAccount: { begin } });
  await openClaim({ ok: false, reason: "signedOut" });
  expect(document.querySelector("[data-install-command]")).toBeNull();
  expect(document.querySelector("[data-install-command-refused]")!.textContent).toContain("Sign in to your Seira account to get a command for your server.");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-sign-in]")!.click(); });
  expect(begin).toHaveBeenCalledTimes(1);
});

it("a Cloud that cannot make a command points back to the SSH way", async () => {
  await openClaim({ ok: false, reason: "unsupported" });
  expect(document.querySelector("[data-install-command]")).toBeNull();
  expect(document.querySelector("[data-install-command-refused]")!.textContent).toContain("Install over SSH");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-use-ssh]")!.click(); });
  expect(document.querySelector("[data-install-address]")).not.toBeNull();
});

it("a command that ran out of time offers a new one", async () => {
  const claimStart = await openClaim();
  await act(async () => { emitClaim({ type: "claimStatus", status: "expired" }); });
  expect(document.querySelector("[data-install-command-refused]")!.textContent).toContain("can no longer be used");
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-install-command-new]")!.click(); });
  expect(claimStart).toHaveBeenCalledTimes(2);
  expect(document.querySelector("[data-install-command]")).not.toBeNull();
});
