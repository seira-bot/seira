// A process of its own that the desktop app starts for one copy of sign-ins and ends as soon as they are sealed, so the
// cookies are gone from memory before anything is sent. Only the app's main process can reach it: it listens on no port,
// and Electron's private parent port is its only way in or out.
import { createSiteCopySender, siteCopySendError, type SiteCopySealInput } from "./browser/site-copy-sender.ts";

type SiteCopyAsk =
  | { id: string; ask: "profiles" }
  | { id: string; ask: "sites"; profileId: string }
  | { id: string; ask: "check"; listing: string; sites: string[] }
  | { id: string; ask: "seal"; input: SiteCopySealInput };
interface ParentPort {
  on(event: "message", listener: (event: { data: SiteCopyAsk }) => void): void;
  postMessage(message: object): void;
}

const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
const sender = createSiteCopySender();

function answer(asked: SiteCopyAsk): Promise<unknown> {
  if (asked.ask === "profiles") return sender.profiles();
  if (asked.ask === "check") return sender.check(asked.listing, asked.sites);
  return asked.ask === "sites" ? sender.sites(asked.profileId) : sender.seal(asked.input);
}

port?.on("message", ({ data }) => {
  void answer(data).then(
    (value) => port.postMessage({ id: data.id, ok: true, value }),
    (error: unknown) => {
      const { problem, message } = siteCopySendError(error);
      port.postMessage({ id: data.id, ok: false, problem, ...(problem === "browser" ? { message } : {}) });
    },
  );
});
