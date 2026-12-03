import { createElement, type EffectCallback } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ effects: [] as EffectCallback[], pair: vi.fn() }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useEffect: (effect: EffectCallback) => { f.effects.push(effect); } }));
vi.mock("../lib/session", async original => ({ ...await original<typeof import("../lib/session")>(), pairWithCode: f.pair, readSessionState: vi.fn().mockResolvedValue({ kind: "unauthenticated", error: "" }) }));
vi.mock("../components/DesktopWorkspaceSwitcher", () => ({ DesktopWorkspaceSwitcher: () => null }));
import { codeProblem, codeReady, openDestination, openInAppLink, PairPage, pairIntro, pairsAutomatically, pairTitle, shownPairMode, TeamLeftPage, teamPage, unencryptedPublic } from "./PairPage";
import en from "../locales/en.json";
import type { EnvironmentDescriptor } from "../lib/session";

const code = "ABCD-EFGH-JK23";
const render = (initialCode: string | null) => { f.effects = []; return renderToStaticMarkup(createElement(PairPage, { initialCode })); };
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const origin = "https://seira.example.com";
let replaced: string[];
const stubLocation = (search: string) => vi.stubGlobal("location", { replace: (url: string) => replaced.push(url), search, origin });
beforeEach(() => {
  f.pair.mockReset(); replaced = [];
  stubLocation("");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
});
afterEach(() => vi.unstubAllGlobals());

it("in the desktop app, a code the link carried connects at once; a browser still asks", () => {
  expect(pairsAutomatically(code, true)).toBe(true);
  expect(pairsAutomatically(code, false)).toBe(false);
  expect(pairsAutomatically(null, true)).toBe(false);
});

it("opening My Cloud from the app needs no click and no code to type", async () => {
  vi.stubGlobal("window", { ogb: { workspaces: {} } });
  f.pair.mockResolvedValue({ ok: true });
  const html = render(code);
  expect(html).toContain("Connecting to this Seira…");
  expect(html).not.toContain("Pairing code"); expect(html).not.toContain("<form");
  f.effects[0](); await flush();
  expect(f.pair).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code }));
  expect(replaced).toEqual([`${origin}/`]);
});

it("a code that no longer works falls back to the form, with the reason", async () => {
  vi.stubGlobal("window", { ogb: { workspaces: {} } });
  f.pair.mockResolvedValue({ ok: false, error: "That pairing code has expired." });
  render(code); f.effects[0](); await flush();
  expect(replaced).toEqual([]);
});

it("a browser keeps the code in the form for the person to confirm", () => {
  vi.stubGlobal("window", {});
  const html = render(code);
  expect(html).toContain(`value="${code}"`); expect(html).toContain(">Connect</button>");
  f.effects[0]?.(); expect(f.pair).not.toHaveBeenCalled();
});

it("My Cloud says where its connection starts, never 'the code shown on the server'", () => {
  const cloud = pairIntro({ mode: "code", sent: false, email: "", cloudHome: true });
  expect(cloud).toContain(`choose ${en["cloudHome.connect"]} in the Seira app`);
  expect(cloud).toContain(`Settings → ${en["settings.section.cloudAccount"]}`);
  expect(cloud).toContain("on your Plan page");
  expect(cloud).not.toContain("from the server");
  expect(pairIntro({ mode: "code", sent: false, email: "", cloudHome: false })).toContain("from the server");
  expect(pairIntro({ mode: "email", sent: true, email: "a@b.test", cloudHome: false })).toContain("a@b.test");
});

it("a team's Cloud is called by the team's name, a person's own Cloud My Cloud", () => {
  const descriptor = (capabilities: Record<string, unknown>) => ({ environmentId: "e", label: "Acme Labs", platform: "linux", version: "1", capabilities: { remoteSessions: true as const, selfUpdate: "operator" as const, ...capabilities } });
  expect(pairTitle(descriptor({ cloudHome: true, cloudTeam: true }), "code")).toBe("Acme Labs");
  expect(pairTitle(descriptor({ cloudHome: true }), "code")).toBe("My Cloud");
  expect(pairTitle(descriptor({}), "email")).toBe("Sign in to Acme Labs");
  expect(pairTitle(null, "code")).toBe("Connect to this Seira");
});

it("names a wrong kind of code instead of letting it be sent as a wrong one", () => {
  expect(codeProblem("1234 5678")).toBe(en["serverError.pair.emailCode"]);
  expect(codeProblem("123456")).toBe(en["serverError.pair.oldCode"]);
  expect(codeProblem(`seira_sess_${"a".repeat(43)}`)).toBe(en["serverError.pair.scriptKey"]);
  expect(codeProblem("7KQ2-M9XD")).toBeNull();
  expect(codeReady("7kq2 m9xd h4tp")).toBe(true);
  expect(codeReady("1234 5678")).toBe(false);
});

it("opens the app at this server's pairing page with the address only, never the code", () => {
  expect(openInAppLink("https://seira.example.com")).toBe("seira://pair?address=https%3A%2F%2Fseira.example.com");
  expect(openInAppLink("http://192.168.1.20:8799")).toBe("seira://pair?address=http%3A%2F%2F192.168.1.20%3A8799");
  for (const link of [openInAppLink("https://seira.example.com"), openInAppLink("http://192.168.1.20:8799")]) {
    expect(link).not.toMatch(/code|token|secret/i);
    expect([...new URL(link).searchParams.keys()]).toEqual(["address"]);
  }
});

it("warns only on plain http across the open internet", () => {
  expect(unencryptedPublic({ protocol: "http:", hostname: "203.0.113.9" })).toBe(true);
  expect(unencryptedPublic({ protocol: "http:", hostname: "192.168.1.20" })).toBe(false);
  expect(unencryptedPublic({ protocol: "https:", hostname: "seira.example.com" })).toBe(false);
});

it("asks for the code first, with email sign-in as a link below, and says how to get a code", async () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { replace: () => {}, protocol: "http:", hostname: "203.0.113.9", origin: "http://203.0.113.9:8799" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ environmentId: "e", label: "hetzner-1", platform: "linux", version: "1", capabilities: { emailSignIn: true } }) }));
  const html = render(code);
  expect(html).toContain(en["pair.notEncrypted"].replace("'", "&#x27;"));
  expect(html).toContain(en["pair.fromLink"]);
  expect(html).toContain("seira://pair?address=http%3A%2F%2F203.0.113.9%3A8799");
  expect(html, "the page's link to the app never carries the code").not.toMatch(/seira:\/\/pair\?[^"]*(code|token)/);
  expect(html).toContain("npx @seira-bot/seira pair");
  expect(html.indexOf("<form")).toBeLessThan(html.indexOf(en["pair.code"]));
});

it("an invite link to a server without email sign-in shows the pairing code form, not the email form", () => {
  expect(shownPairMode("email", true, false)).toBe("code");
  expect(shownPairMode("email", false, false), "before the server answers").toBeNull();
  expect(shownPairMode("email", false, true), "before the server answers").toBeNull();
  expect(shownPairMode("code", false, false)).toBe("code");
  expect(shownPairMode("code", true, true)).toBe("code");
});

it("the first render of an invite link shows neither the email form nor the code form", () => {
  f.effects = [];
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { replace: () => {}, protocol: "http:", hostname: "203.0.113.9", origin: "http://203.0.113.9:8799" });
  const html = renderToStaticMarkup(createElement(PairPage, { initialCode: null, initialEmail: "a@b.test" }));
  expect(html).not.toContain('id="signin-email"');
  expect(html).not.toContain("<form");
  expect(html).not.toContain("<input");
  expect(html).toContain('aria-busy="true"');
});

it("after the environment loads, an invite link gets the email form when the server offers email sign-in and the code form when it does not", async () => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { replace: () => {}, protocol: "http:", hostname: "203.0.113.9", origin: "http://203.0.113.9:8799" });
  const fetched = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ capabilities: { emailSignIn: true } }) });
  vi.stubGlobal("fetch", fetched);
  f.effects = [];
  renderToStaticMarkup(createElement(PairPage, { initialCode: null, initialEmail: "a@b.test" }));
  for (const effect of f.effects) effect();
  await flush();
  expect(fetched).toHaveBeenCalledWith("/.well-known/seira/environment");
  expect(shownPairMode("email", true, true)).toBe("email");
  expect(shownPairMode("email", true, false)).toBe("code");
});

it("a team's Cloud whose session ended offers the way back through Seira Cloud, as the signed-in session told this browser, and only to an https page", () => {
  const team = { environmentId: "e", label: "Acme", platform: "linux", version: "1", capabilities: { remoteSessions: true as const, cloudHome: true as const, cloudTeam: true as const } } as unknown as EnvironmentDescriptor;
  expect(teamPage(team, "https://cloud.seira.bot/cloud/team/t1")).toBe("https://cloud.seira.bot/cloud/team/t1");
  expect(teamPage(team, null), "never told before sign-in").toBeNull();
  for (const bad of ["javascript:alert(1)", "http://evil.example/cloud", "https://u:p@cloud.example/x", "https://cloud.example/x#signin=1", "nope"]) expect(teamPage(team, bad)).toBeNull();
  expect(teamPage({ ...team, capabilities: { remoteSessions: true, cloudHome: true } } as unknown as EnvironmentDescriptor, "https://cloud.seira.bot/cloud/team/t1"), "a My Cloud has no team page").toBeNull();
  expect(en["pair.team.open"].replace("{team}", "Acme")).toBe("Open Acme with Seira Cloud");
});

it("a team's page whose person is no longer in the team says so in one sentence, with nothing to sign in to", () => {
  const html = renderToStaticMarkup(createElement(TeamLeftPage, { team: "Acme" }));
  expect(html).toContain("You&#x27;re no longer in Acme.");
  expect(html).not.toMatch(/<(input|button|a) /);
});

it.each([
  "//evil.example", "/\\evil.example", "javascript:alert(1)", "https://evil.example", "/%2F%2Fevil.example",
  "/\t/evil.example", "/\n/evil.example", "java\nscript:alert(1)", "\t//evil.example", "/pair",
])("signing in never leaves this origin when next is %j", (next) => {
  stubLocation(`?next=${encodeURIComponent(next)}`);
  openDestination();
  expect(replaced).toHaveLength(1);
  const landed = new URL(replaced[0], origin);
  expect(landed.origin).toBe(origin);
  expect(landed.hostname).toBe("seira.example.com");
});

it.each([
  ["?next=%2F%3Fthread%3Dt-1", `${origin}/?thread=t-1`],
  ["?next=%2Fsettings", `${origin}/settings`],
  ["?thread=t-1&bot=b-2", `${origin}/?thread=t-1&bot=b-2`],
  ["", `${origin}/`],
])("signing in with %j still goes to %s", (search, expected) => {
  stubLocation(search);
  openDestination();
  expect(replaced).toEqual([expected]);
});
