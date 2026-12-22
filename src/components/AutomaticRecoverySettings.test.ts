import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigStatus, InstanceInfo } from "@/state/store";
import { AutomaticRecoverySettings } from "./AutomaticRecoverySettings";
import { Switch } from "./SettingsPrimitives";

const fixture = vi.hoisted(() => ({
  values: [] as unknown[], index: 0,
  config: {} as Pick<ConfigStatus, "automaticRecovery" | "automaticRecoveryLaterBackups">,
  instances: [] as InstanceInfo[],
  api: vi.fn(), dispatch: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = initial;
    return [fixture.values[index], (next: unknown) => { fixture.values[index] = next; }];
  },
  useRef: (initial: unknown) => {
    const index = fixture.index++;
    return fixture.values[index] ??= { current: initial };
  },
}));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config, instances: fixture.instances, hiddenInstances: [] }, dispatch: fixture.dispatch }),
}));
vi.mock("@/lib/limit-resets", async (original) => ({ ...await original<typeof import("@/lib/limit-resets")>(), useEngineLimits: () => [] }));

type Node = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function nodes(value: ReactNode): Node[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const node = child as Node;
    return [node, ...nodes(node.props.children)];
  });
}
function render() {
  let tree: ReactNode = null;
  function Capture() { fixture.index = 0; tree = AutomaticRecoverySettings(); return tree; }
  const html = renderToStaticMarkup(createElement(Capture));
  const all = nodes(tree);
  const button = (label: string) => all.find((node) => node.type === "button" && node.props["aria-label"] === label);
  const byId = (id: string) => all.find((node) => node.props.id === id);
  return { html, toggle: all.find((node) => node.type === Switch)!, add: byId("automatic-recovery-engine"), model: (index: number) => byId(`automatic-recovery-model-${index}`)!, button };
}
const click = (node: Node | undefined) => (node!.props.onClick as () => void)();
const choose = (node: Node | undefined, value: string) => (node!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const sent = () => JSON.parse((fixture.api.mock.calls.at(-1)![1] as { body: string }).body) as Record<string, unknown>;
const engine = (id: string, name: string, models: string[]): InstanceInfo => ({ instanceId: id, driverKind: "codex", displayName: name,
  snapshot: { state: "available", authenticated: true }, models: { default: models[0]!, options: models.map((model) => ({ id: model, label: model })) } });
const a1 = { instanceId: "a", model: "a1" }, a2 = { instanceId: "a", model: "a2" }, b1 = { instanceId: "b", model: "b1" };

beforeEach(() => {
  fixture.values = [];
  fixture.config = {};
  fixture.instances = [engine("a", "Alpha", ["a1", "a2"]), engine("b", "Beta", ["b1"])];
  fixture.api.mockReset().mockImplementation((_path: string, init: { body: string }) => Promise.resolve({ ...fixture.config, ...JSON.parse(init.body) as object }));
  fixture.dispatch.mockReset().mockImplementation(({ config }: { config: ConfigStatus }) => { fixture.config = config; });
});

describe("AutomaticRecoverySettings", () => {
  it("starts off with one short line; Learn more explains the usage limit, scope, no replay, charges and a bot's own backups", () => {
    const view = render();
    expect(view.toggle.props.checked).toBe(false);
    expect(view.add).toBeUndefined();
    expect(view.html).toContain("When a bot&#x27;s AI cannot answer, these are tried in order.");
    expect(view.html).not.toContain("Channels are not included");
    expect(view.html).toContain('aria-describedby="automatic-recovery-help"');
    fixture.values[3] = true;
    const more = render().html;
    expect(more).toContain("Work that may have already run is not repeated.");
    expect(more).toContain("At a usage limit, these backups take over even while this is off.");
    expect(more).toContain("Channels are not included");
    expect(more).toContain("can incur charges from its provider");
    expect(more).toContain("Bots with backups of their own (Model → Backup models for this bot) use those instead, whether or not this is on.");
  });

  it("turns on when the first backup is added, and keeps the choice when the save fails", async () => {
    click(render().toggle);
    expect(fixture.api).not.toHaveBeenCalled();
    expect(render().html).toContain("Choose a backup provider and model to turn this on.");
    let reject!: (cause: Error) => void;
    fixture.api.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    choose(render().add, "a");
    choose(render().add, "a");
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual({ automaticRecovery: { enabled: true, backup: a1 } });
    expect(render().toggle.props.disabled).toBe(true);
    reject(new Error("Fixture save failed"));
    await flush();
    expect(render().html).toContain("Fixture save failed");
    expect(render().model(0).props.value).toBe("a1");
    choose(render().model(0), "a2");
    await flush();
    expect(sent()).toEqual({ automaticRecovery: { enabled: true, backup: a2 } });
    expect(render().html).not.toContain("Fixture save failed");
  });

  it("lists every backup in order, adds the next free model of an AI, and moves and removes them", async () => {
    fixture.config = { automaticRecovery: { enabled: true, backup: a1 }, automaticRecoveryLaterBackups: [b1] };
    expect(render().html).toMatch(/1\. Alpha.*2\. Beta/s);
    choose(render().add, "a");
    await flush();
    expect(sent()).toEqual({ automaticRecovery: { enabled: true, backup: a1 }, automaticRecoveryLaterBackups: [b1, a2] });
    click(render().button("Move Beta up"));
    await flush();
    expect(sent()).toEqual({ automaticRecovery: { enabled: true, backup: b1 }, automaticRecoveryLaterBackups: [a1, a2] });
    click(render().button("Remove Beta"));
    await flush();
    expect(sent()).toEqual({ automaticRecovery: { enabled: true, backup: a1 }, automaticRecoveryLaterBackups: [a2] });
  });

  it("stops offering a backup at five", () => {
    fixture.config = { automaticRecovery: { enabled: true, backup: a1 }, automaticRecoveryLaterBackups: [a2, b1, { instanceId: "b", model: "b2" }, { instanceId: "b", model: "b3" }] };
    expect(render().add).toBeUndefined();
  });

  it("turns off without sending later backups, and turns off when the last backup is removed", async () => {
    const gone = { instanceId: "gone", model: "old" };
    fixture.config = { automaticRecovery: { enabled: true, backup: a1 }, automaticRecoveryLaterBackups: [gone] };
    expect(render().html).toContain("old (unavailable)");
    click(render().toggle);
    await flush();
    expect(sent()).toEqual({ automaticRecovery: { enabled: false, backup: a1 } });
    fixture.config = { automaticRecovery: { enabled: true, backup: a1 } };
    click(render().button("Remove Alpha"));
    await flush();
    expect(sent()).toEqual({ automaticRecovery: { enabled: false } });
    expect(render().add).toBeUndefined();
  });

  it("shows the saved order again when a change is refused", async () => {
    fixture.config = { automaticRecovery: { enabled: true, backup: a1 }, automaticRecoveryLaterBackups: [b1] };
    fixture.api.mockRejectedValueOnce(new Error("Refused"));
    click(render().button("Move Beta up"));
    await flush();
    expect(render().html).toMatch(/Refused.*1\. Alpha.*2\. Beta/s);
  });
});
