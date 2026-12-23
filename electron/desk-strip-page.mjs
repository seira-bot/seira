// The page of the strip above other apps. Security: it holds no network source, it builds every node with createElement
// and textContent, and a picture is only a data URL that main made.

export const DESK_STRIP_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
/** Heights in px that main sizes the window with: one bot, the row with the hide button, and the padding around both. */
export const DESK_STRIP_SIZE = Object.freeze({ width: 56, bot: 44, foot: 34, pad: 6 });

const { width, bot, foot, pad } = DESK_STRIP_SIZE;

const STYLE = `
:root{color-scheme:dark;--back:#0c0f14;--ink:#f2f2f3;--ink2:rgba(242,242,243,.68);--hover:rgba(255,255,255,.09);--unread:#4f8dff;--ok:#3ccf8e;--wait:#f5a524}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:13px/18px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:var(--ink);-webkit-user-select:none;user-select:none}
#strip{display:flex;flex-direction:column;width:${width}px;height:100%;padding:${pad}px 0;border-radius:16px;background:var(--back);box-shadow:inset 0 0 0 1px rgba(236,238,241,.14)}
#bots{flex:1;min-height:0;margin:0;padding:0;list-style:none;overflow-y:auto;scrollbar-width:none}
#bots::-webkit-scrollbar{display:none}
#bots li{display:grid;place-items:center;height:${bot}px}
button{position:relative;display:grid;place-items:center;padding:0;border:0;border-radius:10px;background:none;color:inherit;font:inherit;cursor:pointer}
button:hover{background:var(--hover)}
.bot{width:40px;height:40px}
.face{display:grid;place-items:center;width:32px;height:32px;border-radius:50%;background:var(--c,#6b7280) center/cover no-repeat;color:#fff;font-weight:600;font-size:14px}
.dot{position:absolute;width:12px;height:12px;border-radius:50%;border:2px solid var(--back)}
.unread{top:1px;right:1px;background:var(--unread)}
.working,.waiting{bottom:1px;right:1px}
.working{background:var(--ok)}
.waiting{background:var(--wait)}
#foot{display:grid;place-items:end center;height:${foot}px;flex:none}
#hide{width:28px;height:28px;color:var(--ink2)}
#hide:hover{color:var(--ink)}
`;

/** `render(view)` is called by main. `window.strip` comes from desk-strip-preload.cjs and is read-only, so no variable here may
 * have that name. */
export const DESK_STRIP_SCRIPT = `
"use strict";
var PNG = /^data:image\\/png;base64,[A-Za-z0-9+\\/=]+$/, HEX = /^#[0-9a-fA-F]{6}$/;
var panel = document.getElementById("strip"), list = document.getElementById("bots"), hide = document.getElementById("hide");
function dot(button, kind) {
  var mark = document.createElement("span");
  mark.className = "dot " + kind;
  button.appendChild(mark);
}
function row(bot, labels) {
  var item = document.createElement("li"), button = document.createElement("button"), face = document.createElement("span");
  var words = [bot.name];
  button.type = "button";
  button.className = "bot";
  face.className = "face";
  if (bot.color && HEX.test(bot.color)) face.style.setProperty("--c", bot.color);
  if (bot.avatar && PNG.test(bot.avatar)) face.style.backgroundImage = 'url("' + bot.avatar + '")';
  else face.textContent = Array.from(bot.name)[0].toUpperCase();
  button.appendChild(face);
  if (bot.state !== "idle") { dot(button, bot.state); words.push(bot.state === "waiting" ? labels.waiting : labels.working); }
  if (bot.unread) { dot(button, "unread"); words.push(labels.unread); }
  button.title = words.join(" \\u00b7 ");
  button.setAttribute("aria-label", button.title);
  button.addEventListener("click", function () { window.strip.open(bot.botId); });
  item.appendChild(button);
  return item;
}
function render(view) {
  var top = list.scrollTop;
  panel.setAttribute("aria-label", view.labels.strip);
  hide.title = view.labels.hide;
  hide.setAttribute("aria-label", view.labels.hide);
  list.replaceChildren.apply(list, view.bots.map(function (bot) { return row(bot, view.labels); }));
  list.scrollTop = top;
}
hide.addEventListener("click", function () { window.strip.hide(); });
`;

export function deskStripPageHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${DESK_STRIP_CSP}"><style>${STYLE}</style></head>`
    + `<body><nav id="strip"><ul id="bots"></ul><div id="foot"><button id="hide" type="button"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div></nav>`
    + `<script>${DESK_STRIP_SCRIPT}</script></body></html>`;
}
