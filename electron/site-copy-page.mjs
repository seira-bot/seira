// The page of the window that copies signed-in sites. Security: it holds no network source, and it builds every node with
// createElement and textContent, because bot and server names are another computer's words. It decides nothing: it draws
// the step main sends (site-copy-view.mjs) and says what the person picked.

export const SITE_COPY_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

// Midnight and Daylight, as src/styles.css has them.
const LIGHT = "color-scheme:light;--app:#fcfcfc;--card:#efefef;--inset:#e9e9e9;--control:#e3e3e3;--line:#1c1c1c3d;--ink:#1c1c1c;--ink2:#1c1c1cad;--ink3:#1c1c1ca6;--accent:#126fd4;--focus:#0b6dd3;--danger:#cd2834;--warning:#9c5b00";
const STYLE = `
:root{color-scheme:dark light}
body{color-scheme:dark;--app:#121212;--card:#1f1f1f;--inset:#1b1b1b;--control:#282828;--line:#383838;--ink:#f5f5f5;--ink2:#f5f5f5a8;--ink3:#f5f5f591;--accent:#1084fe;--focus:#459ffe;--danger:#ff5667;--warning:#ff9800}
body.light{${LIGHT}}
@media (prefers-color-scheme:light){body:not(.dark){${LIGHT}}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:var(--app);color:var(--ink);font:13px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
[hidden]{display:none!important}
main{display:flex;flex-direction:column;height:100%}
h1{margin:0;padding:20px 20px 12px;font-size:17px;line-height:24px;font-weight:600;overflow-wrap:anywhere}
#body{min-height:0;overflow-y:auto;padding:0 20px 16px;display:flex;flex-direction:column;gap:12px}
#body>*{flex:none}
#pin{flex:none;padding:0 20px}
#foot{flex:none;display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:auto;padding:12px 20px 16px}
#foot .back{margin-inline-end:auto}
p{margin:0;color:var(--ink2);overflow-wrap:anywhere}
p.quiet{color:var(--ink3);font-size:12px;line-height:16px}
p.notice{color:var(--danger)}
p.changed{color:var(--warning)}
fieldset{min-width:0;margin:0;padding:0;border:0}
legend{padding:0 0 4px;font-size:12px;line-height:16px;font-weight:500;color:var(--ink3)}
fieldset p{padding:4px 8px 0}
.row{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border-radius:8px;cursor:pointer}
.row:hover{background:color-mix(in srgb,var(--ink) 6%,transparent)}
.row.off{opacity:.5;cursor:default}
.row.off:hover{background:none}
.row input{flex:none;width:14px;height:14px;margin:2px 0;accent-color:var(--accent)}
.text{flex:1;min-width:0}
.name{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.note{display:block;color:var(--ink3);font-size:12px;line-height:16px;overflow-wrap:anywhere}
.aside{flex:none;max-width:45%;color:var(--ink3);font-size:12px;line-height:18px}
.find{position:sticky;top:0;z-index:1;display:flex;flex-direction:column;gap:4px;padding-bottom:4px;background:var(--app)}
input[type=search]{width:100%;height:34px;padding:0 12px;border:1px solid var(--line);border-radius:8px;background:var(--inset);color:var(--ink);font:inherit}
input[type=search]::placeholder{color:var(--ink3)}
dl{display:grid;grid-template-columns:minmax(72px,auto) minmax(0,1fr);gap:8px 16px;margin:0}
dt{color:var(--ink3);max-width:128px}
dd{margin:0;overflow-wrap:anywhere}
.sites{display:flex;flex-wrap:wrap;gap:4px;max-height:128px;margin:0;padding:0;overflow-y:auto;list-style:none}
.sites li{max-width:100%;padding:2px 8px;border-radius:999px;background:var(--control);font-size:12px;line-height:16px;overflow-wrap:anywhere}
.warnings{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:12px;background:var(--card)}
.warnings p{display:flex;gap:8px;color:var(--ink)}
.warnings svg{flex:none;margin-top:1px;color:var(--warning)}
button{min-height:32px;padding:4px 14px;border:1px solid var(--line);border-radius:999px;background:var(--control);color:var(--ink);font:inherit;font-weight:500;cursor:pointer}
button:hover:enabled{background:color-mix(in srgb,var(--ink) 8%,var(--control))}
button.primary{border-color:transparent;background:var(--ink);color:var(--app)}
button.primary:hover:enabled{background:color-mix(in srgb,var(--ink) 88%,var(--app))}
button:disabled{opacity:.5;cursor:default}
button.primary:disabled{opacity:1;background:color-mix(in srgb,var(--ink) 14%,transparent);color:color-mix(in srgb,var(--ink) 45%,transparent)}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
input[type=search]:focus-visible{outline:none;border-color:var(--focus)}
.row:has(:focus-visible){background:color-mix(in srgb,var(--ink) 6%,transparent)}
`;

/** `window.siteCopy` comes from site-copy-preload.cjs. */
export const SITE_COPY_SCRIPT = `
"use strict";
const $ = (id) => document.getElementById(id);
const main = document.querySelector("main"), title = $("title"), body = $("body"), pin = $("pin"), foot = $("foot");
const act = (what) => { void window.siteCopy.act(what); };
let shown = null;

function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}
function button(label, run, className, off) {
  const node = el("button", className, label);
  node.type = "button";
  node.disabled = off === true;
  node.addEventListener("click", run);
  return node;
}
const leave = (label, className) => button(label, () => act({ do: "close" }), className);
const back = (label) => button(label, () => act({ do: "back" }), "back");

function row(kind, group, { value, name, note, aside, checked, off }) {
  const input = el("input"), words = el("span", "name", name);
  input.type = kind;
  input.name = group;
  input.value = value;
  input.checked = checked === true;
  input.disabled = off === true;
  words.title = name;
  words.dir = "auto";
  return el("label", off ? "row off" : "row", input, el("span", "text", words, note && el("span", "note", note)), aside && el("span", "aside", aside));
}
const picked = (group) => body.querySelector('input[name="' + group + '"]:checked')?.value ?? null;

function lines(view) {
  const close = leave(view.buttons.close, view.primary === "close" ? "primary" : "");
  const again = view.buttons.again && button(view.buttons.again, () => act({ do: "again" }), view.primary === "again" ? "primary" : "");
  const buttons = !again ? [close] : view.primary === "again" ? [close, again] : [again, close], focus = buttons.at(-1);
  focus.setAttribute("aria-describedby", "body");
  return { content: view.lines.map((words) => el("p", "", words)), buttons, focus };
}

const steps = {
  loading: lines, copying: lines, done: lines, stopped: lines,
  choose(view) {
    const next = button(view.buttons.next, () => act({ do: "choose", profile: picked("profile"), bot: picked("bot") }), "primary", true);
    const group = (name, { label, rows, foot: more }) => {
      const set = el("fieldset", "", el("legend", "", label), ...rows.map((entry) => row("radio", name, entry)), more && el("p", "quiet", more));
      set.disabled = view.busy;
      return set;
    };
    const content = [el("p", "", view.lead), group("profile", view.from), group("bot", view.to)];
    const cancel = leave(view.buttons.close);
    const ready = () => { next.disabled = view.busy || picked("profile") === null || picked("bot") === null; };
    for (const node of content) node.addEventListener("change", ready);
    return { content, buttons: [cancel, next], focus: view.busy ? cancel : content[1].querySelector("input:checked"), ready };
  },
  sites(view) {
    const chosen = new Set(view.rows.filter(({ checked }) => checked).map(({ value }) => value));
    const next = button(view.buttons.next, () => act({ do: "sites", sites: [...chosen] }), "primary");
    const rows = view.rows.map((entry) => ({ name: entry.name.toLowerCase(), node: row("checkbox", "site", entry) }));
    const list = el("div", "", ...rows.map(({ node }) => node)), none = el("p", "", view.noMatch), search = el("input"), count = el("p", "quiet");
    none.hidden = true;
    search.type = "search";
    search.placeholder = view.search;
    search.setAttribute("aria-label", view.search);
    search.addEventListener("input", () => {
      const word = search.value.trim().toLowerCase();
      for (const { name, node } of rows) node.hidden = !name.includes(word);
      none.hidden = rows.some(({ node }) => !node.hidden);
    });
    count.setAttribute("role", "status");
    const ready = () => {
      const size = chosen.size;
      next.disabled = size === 0 || size > view.max;
      count.textContent = size === 0 ? view.count.none : size > view.max ? view.count.max : size === 1 ? view.count.one : view.count.other.replace("{count}", String(size));
    };
    list.addEventListener("change", ({ target }) => { if (target.checked) chosen.add(target.value); else chosen.delete(target.value); ready(); });
    const some = rows.length > 0, before = back(view.buttons.back);
    return { content: [el("p", "", view.lead), ...(some ? [el("div", "find", search, count), list, none] : []), ...(view.foot ? [el("p", "quiet", view.foot)] : [])],
      buttons: [before, leave(view.buttons.close), next], focus: some ? search : before, ready };
  },
  consent(view) {
    const facts = el("dl", "", ...view.facts.flatMap(({ label, value, items }) => [el("dt", "", label),
      el("dd", "", items ? el("ul", "sites", ...items.map((item) => el("li", "", item))) : value)]));
    const warnings = el("div", "warnings", ...view.warnings.map((words) => el("p", "", $("alert").content.cloneNode(true), el("span", "", words))));
    const cancel = leave(view.buttons.close), copy = button(view.buttons.next, () => act({ do: "copy" }), "primary");
    for (const node of [cancel, copy]) node.setAttribute("aria-describedby", "pin");
    // Pinned below the part that scrolls, so a long list of sites never pushes the warnings out of view.
    return { content: [facts], pinned: [warnings], buttons: [back(view.buttons.back), cancel, copy], focus: cancel };
  },
};

function render(view) {
  const { content, pinned = [], buttons, focus, ready } = steps[view.step](view);
  const top = shown === view.step ? body.scrollTop : 0;
  document.documentElement.lang = view.lang;
  title.textContent = view.title;
  main.setAttribute("aria-busy", String(view.busy === true || view.step === "loading" || view.step === "copying"));
  const notice = view.notice && el("p", view.step === "consent" ? "notice changed" : "notice", view.notice);
  if (notice) notice.setAttribute("role", "alert");
  body.replaceChildren(...(notice ? [notice] : []), ...content);
  pin.replaceChildren(...pinned);
  foot.replaceChildren(...buttons);
  ready?.();
  body.scrollTop = top;
  shown = view.step;
  focus?.focus();
}
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !(event.target.type === "search" && event.target.value)) act({ do: "close" });
});
window.siteCopy.onView(render);
window.siteCopy.onTheme((theme) => { document.body.className = theme ?? ""; });
`;

export function siteCopyPageHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SITE_COPY_CSP}"><title>Seira</title><style>${STYLE}</style></head>`
    + `<body><main aria-labelledby="title"><h1 id="title" aria-live="polite"></h1><div id="body"></div><div id="pin"></div><footer id="foot"></footer></main>`
    + `<template id="alert"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg></template>`
    + `<script>${SITE_COPY_SCRIPT}</script></body></html>`;
}
