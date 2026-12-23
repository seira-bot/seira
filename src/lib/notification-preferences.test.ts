import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hook = vi.hoisted(() => ({
  subscribe: undefined as undefined | ((listener: () => void) => () => void),
  snapshot: undefined as undefined | (() => boolean),
  serverSnapshot: undefined as undefined | (() => boolean),
}));

vi.mock("react", () => ({
  useSyncExternalStore: (
    subscribe: (listener: () => void) => () => void,
    snapshot: () => boolean,
    serverSnapshot: () => boolean,
  ) => {
    Object.assign(hook, { subscribe, snapshot, serverSnapshot });
    return snapshot();
  },
}));

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
  };
}

let local: ReturnType<typeof memoryStorage>;
let browser: EventTarget;

function storageEvent(key: string | null, storageArea: unknown = local) {
  browser.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea }));
}

beforeEach(() => {
  vi.resetModules();
  local = memoryStorage();
  browser = new EventTarget();
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("window", browser);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("notification sounds preference", () => {
  it("defaults on and ignores malformed values without writing anything", async () => {
    const preference = await import("./notification-preferences");
    expect(preference.useNotificationSounds()).toBe(true);
    expect(preference.notificationSoundsEnabled()).toBe(true);
    expect(hook.serverSnapshot!()).toBe(true);
    for (const value of ["", "false", "broken", "1"]) {
      local.setItem(preference.NOTIFICATION_SOUNDS_KEY, value);
      expect(preference.useNotificationSounds()).toBe(true);
    }
    local.setItem.mockClear();
    preference.useNotificationSounds();
    expect(local.setItem).not.toHaveBeenCalled();
  });

  it("persists both choices through a renderer reload", async () => {
    let preference = await import("./notification-preferences");
    preference.setNotificationSounds(false);
    expect(local.getItem(preference.NOTIFICATION_SOUNDS_KEY)).toBe("0");
    expect(preference.useNotificationSounds()).toBe(false);
    expect(preference.notificationSoundsEnabled()).toBe(false);

    vi.resetModules();
    preference = await import("./notification-preferences");
    expect(preference.notificationSoundsEnabled()).toBe(false);
    preference.setNotificationSounds(true);
    expect(local.getItem(preference.NOTIFICATION_SOUNDS_KEY)).toBe("1");
    vi.resetModules();
    preference = await import("./notification-preferences");
    expect(preference.useNotificationSounds()).toBe(true);
  });

  it("notifies mounted consumers immediately and unsubscribes cleanly", async () => {
    const preference = await import("./notification-preferences");
    preference.useNotificationSounds();
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = hook.subscribe!(first);
    const unsubscribeSecond = hook.subscribe!(second);
    preference.setNotificationSounds(false);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(hook.snapshot!()).toBe(false);

    unsubscribeFirst();
    preference.setNotificationSounds(true);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
    unsubscribeSecond();
    preference.setNotificationSounds(false);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("follows cross-window changes and clear, ignoring other storage", async () => {
    const preference = await import("./notification-preferences");
    preference.useNotificationSounds();
    const listener = vi.fn();
    const unsubscribe = hook.subscribe!(listener);
    local.setItem(preference.NOTIFICATION_SOUNDS_KEY, "0");
    storageEvent(preference.NOTIFICATION_SOUNDS_KEY);
    expect(listener).toHaveBeenCalledOnce();
    expect(hook.snapshot!()).toBe(false);

    storageEvent("other-key");
    storageEvent(preference.NOTIFICATION_SOUNDS_KEY, memoryStorage());
    expect(listener).toHaveBeenCalledOnce();

    local.clear();
    storageEvent(null);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(hook.snapshot!()).toBe(true);
    unsubscribe();
    storageEvent(null);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("follows another window's choice after Settings has unmounted", async () => {
    const preference = await import("./notification-preferences");
    preference.setNotificationSounds(false);
    expect(preference.notificationSoundsEnabled()).toBe(false);
    local.setItem(preference.NOTIFICATION_SOUNDS_KEY, "1");
    expect(preference.notificationSoundsEnabled()).toBe(true);
  });

  it.each(["getter", "read", "write", "missing"])("keeps the choice usable when storage fails at %s", async (failure) => {
    if (failure === "getter") {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
    } else if (failure === "missing") {
      vi.stubGlobal("localStorage", undefined);
    } else {
      if (failure === "write") local.setItem.mockImplementation(() => { throw new Error("blocked"); });
      if (failure === "read") local.getItem.mockImplementation(() => { throw new Error("blocked"); });
    }
    const preference = await import("./notification-preferences");
    expect(preference.useNotificationSounds()).toBe(true);
    preference.setNotificationSounds(false);
    expect(preference.useNotificationSounds()).toBe(false);
    expect(preference.notificationSoundsEnabled()).toBe(false);
    preference.setNotificationSounds(true);
    expect(preference.useNotificationSounds()).toBe(true);
  });
});

describe("every event in the Inbox", () => {
  const load = async () => { vi.resetModules(); return import("./notification-preferences"); };

  it("is on for a person who had the notification feed on, and stays on across reloads", async () => {
    local.setItem("seira-notification-feed", "1");
    expect((await load()).useInboxEveryEvent()).toBe(true);
    expect((await load()).inboxEveryEvent()).toBe(true);
  });

  it.each([null, "0"])("is off for a person whose feed was off or never set (%s)", async (stored) => {
    if (stored !== null) local.setItem("seira-notification-feed", stored);
    const preference = await load();
    expect(preference.useInboxEveryEvent()).toBe(false);
    expect(hook.serverSnapshot?.()).toBe(false);
  });

  it.each([["1", false], ["0", true]] as const)("lets the person's new choice win over a stored feed of %s", async (stored, choice) => {
    local.setItem("seira-notification-feed", stored);
    (await load()).setInboxEveryEvent(choice);
    expect(local.getItem("seira-inbox-every-event")).toBe(choice ? "1" : "0");
    expect(local.getItem("seira-notification-feed")).toBeNull();
    const preference = await load();
    expect(preference.inboxEveryEvent()).toBe(choice);
    expect(preference.notificationSoundsEnabled()).toBe(true);
  });

  it("holds the choice for the session when storage refuses it", async () => {
    local.setItem("seira-notification-feed", "1");
    local.setItem.mockImplementation(() => { throw new Error("full"); });
    const preference = await load();
    preference.setInboxEveryEvent(false);
    expect(preference.inboxEveryEvent()).toBe(false);
    expect(local.getItem("seira-notification-feed"), "nothing is dropped before the new choice is saved").toBe("1");
  });

  it("follows another window's choice", async () => {
    const preference = await load();
    const listener = vi.fn();
    expect(preference.useInboxEveryEvent()).toBe(false);
    const unsubscribe = hook.subscribe!(listener);
    local.setItem("seira-inbox-every-event", "1");
    storageEvent("seira-inbox-every-event");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(preference.inboxEveryEvent()).toBe(true);
    unsubscribe();
  });
});

describe("finished-work notifications preference", () => {
  it("defaults on and persists changes", async () => {
    let preference = await import("./notification-preferences");
    expect(preference.finishedNotificationsEnabled()).toBe(true);
    preference.setFinishedNotifications(false);
    expect(local.getItem(preference.FINISHED_NOTIFICATIONS_KEY)).toBe("0");
    expect(preference.useFinishedNotifications()).toBe(false);
    vi.resetModules();
    preference = await import("./notification-preferences");
    expect(preference.finishedNotificationsEnabled()).toBe(false);
    preference.setFinishedNotifications(true);
    expect(local.getItem(preference.FINISHED_NOTIFICATIONS_KEY)).toBe("1");
    expect(preference.finishedNotificationsEnabled()).toBe(true);
  });
});
