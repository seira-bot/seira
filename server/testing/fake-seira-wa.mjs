// A test double for `seira-wa`. It speaks the contract in shared/whatsapp-wire.ts over stdin and stdout
// and touches no network and no real account.
//
// The `ref` of a file is its content in base64url, and `download` writes that content.
//
// Options (all optional):
//   --numbers=a,b           numbers that it reports as connected after `hello`
//   --no-hello              never sends `hello`
//   --emit=<json array>     frames to send right after `hello`
//   --connect-after=<ms>    reports them as connected only after this time
//   --account=a,b           the addresses of the number itself, sent before `connected`. Without it they are made up, and
//                           `none` sends none
//   --unconfirmed=<path>    keeps the `--emit` events in this file until they are stored, and sends them again at the next start
//   --push=<path>           sends the frames of this JSON file and deletes it, each time that the file appears
//   --exit-after=<ms>       exits with code 1 this long after `hello`
//   --link=fail             answers link commands with an error
//   --send=<error>          answers `send` with this error, or never with `silent`
//   --echo=before|after     sends each sent message back as a message of the number, before or after its result
//   --echo-chat=<address>   names the chat of an echo by this address
//   --link-codes=<json>     the codes of one link, one after another: [["code", <seconds that it lives>], ...]
//   --link-when=<path>      the phone links the number when this file exists. Without a file, the link ends with an error
//                           after its last code ran out. The addresses in the file, if any, are those of this phone
//   --session=<path>        keeps the addresses of each linked number in this file. A number of the list that is in it is
//                           reported as connected, and every other one as logged out
//   --history=<json>        what the phone does with each `history_request`, one after another: an array of older messages,
//                           "silent" for no answer, or an error
//   --download=<error>      answers `download` with this error, or never with `silent`
//   --log=<path>            appends one JSON line per received frame: its type and ids, never its content
import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

import { parseWaCommand } from "../../shared/whatsapp-wire.ts";

const options = new Map();
for (const arg of process.argv.slice(2)) {
  const [name, ...rest] = arg.replace(/^--/, "").split("=");
  options.set(name, rest.length ? rest.join("=") : true);
}

const logPath = options.get("log");
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
let sent = 0;
/** The links that wait for the phone, by number: a function that ends each one. */
const linking = new Map();
/** The linked numbers and their addresses, with `--session`. */
const sessionPath = options.get("session");
const session = sessionPath && existsSync(sessionPath) ? JSON.parse(readFileSync(sessionPath, "utf8")) : {};
function keepSession(number, addresses) {
  if (!sessionPath) return;
  if (addresses) session[number] = addresses;
  else delete session[number];
  writeFileSync(sessionPath, JSON.stringify(session));
}
let listed = [];
const older = JSON.parse(options.get("history") ?? "[]");
let batches = 0;

if (!options.has("no-hello")) send({ type: "hello", version: 1 });
for (const number of String(options.get("numbers") ?? "").split(",").filter(Boolean)) {
  // Like `seira-wa`, which tells whose phone it is before anything else of a number.
  if (options.get("account") !== "none") send({ type: "account", number, addresses: String(options.get("account") ?? `${number}@lid`).split(",") });
  const connected = () => send({ type: "status", number, state: "connected" });
  if (options.has("connect-after")) setTimeout(connected, Number(options.get("connect-after")));
  else connected();
}
// Like WhatsApp, `--unconfirmed` keeps each event until the server answers `stored`, also after a restart.
const unconfirmedPath = options.get("unconfirmed");
const readUnconfirmed = () => JSON.parse(readFileSync(unconfirmedPath, "utf8"));
if (unconfirmedPath && !existsSync(unconfirmedPath)) writeFileSync(unconfirmedPath, options.get("emit") ?? "[]");
const first = unconfirmedPath ? readUnconfirmed() : JSON.parse(options.get("emit") ?? "[]");
for (const frame of first) send(frame);
if (options.has("push")) {
  const path = options.get("push");
  setInterval(() => {
    if (!existsSync(path)) return;
    // The next file can come at any time, so this one gets out of its way first.
    renameSync(path, `${path}.taken`);
    const frames = JSON.parse(readFileSync(`${path}.taken`, "utf8"));
    unlinkSync(`${path}.taken`);
    for (const frame of frames) send(frame);
  }, 20);
}
if (options.has("exit-after")) setTimeout(() => process.exit(1), Number(options.get("exit-after")));

/** Issues each code when the one before it ran out, and looks for the file that stands for the phone. */
function waitForPhone({ type, id, number }, linked, fail) {
  const codes = JSON.parse(options.get("link-codes"));
  const end = (how) => {
    clearTimeout(next);
    clearInterval(look);
    linking.delete(number);
    how();
  };
  let next;
  const issue = () => {
    const code = codes.shift();
    if (!code) return end(() => fail("failed"));
    send({ type: type === "link_qr" ? "qr" : "pair_code", id, number, code: code[0], expires_in: code[1] });
    next = setTimeout(issue, code[1] * 1000);
  };
  const look = setInterval(() => {
    if (options.has("link-when") && existsSync(options.get("link-when"))) end(() => linked(readFileSync(options.get("link-when"), "utf8").trim()));
  }, 20);
  linking.set(number, () => end(() => fail("failed")));
  issue();
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const parsed = parseWaCommand(line);
  if (!parsed.ok) process.exit(1);
  const command = parsed.value;
  if (logPath) {
    appendFileSync(logPath, `${JSON.stringify({ type: command.type, numbers: command.numbers, id: command.id, event: command.event, before: command.before, count: command.count, outcome: command.outcome })}\n`);
  }
  if (command.type === "shutdown") process.exit(0);
  if (command.type === "numbers") {
    const added = command.numbers.filter((number) => !listed.includes(number));
    listed = command.numbers;
    for (const number of sessionPath ? added : []) {
      if (session[number]) send({ type: "account", number, addresses: session[number] });
      send({ type: "status", number, state: session[number] ? "connected" : "logged_out" });
    }
    return;
  }
  if (command.type === "stored") {
    if (unconfirmedPath && command.outcome !== "failed") writeFileSync(unconfirmedPath, JSON.stringify(readUnconfirmed().filter((frame) => frame.eid !== command.event)));
    return;
  }

  const { id, number } = command;
  const done = (extra = {}) => send({ type: "result", id, number, ok: true, ...extra });
  const fail = (error) => send({ type: "result", id, number, ok: false, error });
  const linked = (phone) => {
    const addresses = String(phone || (options.get("account") ?? "")).split(",").filter(Boolean);
    keepSession(number, addresses);
    if (addresses.length) send({ type: "account", number, addresses });
    send({ type: "status", number, state: "connected" });
    done();
  };

  switch (command.type) {
    case "link_qr":
    case "link_code":
      if (linking.has(number)) return fail("rejected");
      send({ type: "status", number, state: "pairing" });
      if (options.get("link") === "fail") return fail("rejected");
      if (options.has("link-codes")) return waitForPhone(command, linked, fail);
      if (command.type === "link_qr") send({ type: "qr", id, number, code: "fake-qr-code", expires_in: 60 });
      else send({ type: "pair_code", id, number, code: "ABCD-1234", expires_in: 60 });
      setTimeout(() => linked(), 10);
      return;
    case "send":
      if (options.get("send") === "silent") return;
      if (options.has("send")) return fail(options.get("send"));
      sent += 1;
      {
        const message = command.message ?? `FAKE${sent}`;
        const echo = () => send({
          type: "msg", number, eid: `echo-${sent}`, source: "live",
          message: { chat: options.get("echo-chat") ?? command.chat, id: message, sender: "1555010009@s.whatsapp.net", from_me: true, at: Date.now(), kind: "text", text: command.text ?? "" },
        });
        if (options.get("echo") === "before") echo();
        done({ message });
        if (options.get("echo") === "after") echo();
        return;
      }
    case "history_request": {
      const answer = older.shift() ?? "silent";
      if (typeof answer === "string" && answer !== "silent") return fail(answer);
      done();
      if (answer === "silent") return;
      batches += 1;
      return send({ type: "history", number, eid: `older-${batches}`, id, messages: answer, last: true, progress: 1 });
    }
    case "download": {
      const error = options.get("download");
      if (error === "silent") return;
      if (error) return fail(error);
      try {
        writeFileSync(command.path, Buffer.from(command.ref, "base64url"), { flag: "r+" });
      } catch {
        return fail("invalid");
      }
      return done();
    }
    case "logout":
      linking.get(number)?.();
      keepSession(number);
      send({ type: "status", number, state: "logged_out" });
      return done();
    default:
      return done();
  }
});
lines.on("close", () => process.exit(0));
