// The namespaces of Office files in both editions of ECMA-376 (transitional and strict), by the prefix used here.
const NAMESPACES: ReadonlyMap<string, string> = new Map([
  ["http://schemas.openxmlformats.org/wordprocessingml/2006/main", "w"],
  ["http://purl.oclc.org/ooxml/wordprocessingml/main", "w"],
  ["http://schemas.microsoft.com/office/word/2010/wordml", "w14"],
  ["http://schemas.openxmlformats.org/officeDocument/2006/relationships", "r"],
  ["http://purl.oclc.org/ooxml/officeDocument/relationships", "r"],
  ["http://schemas.openxmlformats.org/officeDocument/2006/math", "m"],
  ["http://purl.oclc.org/ooxml/officeDocument/math", "m"],
  ["http://schemas.openxmlformats.org/drawingml/2006/picture", "pic"],
  ["http://purl.oclc.org/ooxml/drawingml/picture", "pic"],
  ["http://schemas.openxmlformats.org/drawingml/2006/chart", "c"],
  ["http://purl.oclc.org/ooxml/drawingml/chart", "c"],
  ["http://schemas.openxmlformats.org/drawingml/2006/diagram", "dgm"],
  ["http://purl.oclc.org/ooxml/drawingml/diagram", "dgm"],
  ["http://schemas.openxmlformats.org/markup-compatibility/2006", "mc"],
  ["http://schemas.openxmlformats.org/package/2006/relationships", "rel"],
  ["http://purl.org/dc/elements/1.1/", "dc"],
  ["urn:schemas-microsoft-com:vml", "v"],
  ["urn:schemas-microsoft-com:office:office", "o"],
  ["http://www.w3.org/XML/1998/namespace", "xml"],
]);

export interface XmlNode {
  /** The local name after the prefix NAMESPACES gives its namespace, whatever prefix the file uses; `?:` for any other. */
  name: string;
  attrs: Readonly<Record<string, string>>;
  children: readonly XmlNode[];
  /** The text directly inside, without the text of its children. */
  text: string;
}

export interface XmlLimits { elements: number; depth: number; /** Called now and then: throws when the time is up. */ tick(): void }

export class XmlRefused extends Error {
  readonly reason: "malformed" | "too-big";
  constructor(reason: "malformed" | "too-big", message: string) {
    super(message);
    this.reason = reason;
  }
}

const malformed = (message: string) => new XmlRefused("malformed", message);
const ENTITIES: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const NO_ATTRS: Readonly<Record<string, string>> = Object.freeze(Object.create(null) as Record<string, string>);
const TICK_ELEMENTS = 2_048;

/** XML 1.0 `Char`. */
const allowed = (code: number) => code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff);

function decode(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&([#\w]{0,12};)?/g, (_match, body: string | undefined) => {
    const name = body?.slice(0, -1) ?? "";
    const number = /^#(?:x([0-9a-f]+)|(\d+))$/i.exec(name);
    if (number) {
      const code = number[1] ? Number.parseInt(number[1], 16) : Number(number[2]);
      return allowed(code) ? String.fromCodePoint(code) : "";
    }
    const value = Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : undefined;
    if (value === undefined) throw malformed("The XML has an unknown entity.");
    return value;
  });
}

function decodeBytes(bytes: Uint8Array): string {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw malformed("The XML is not in the encoding it uses.");
  }
}

const space = (code: number) => code === 32 || code === 10 || code === 9 || code === 13;
const nameEnds = (code: number) => space(code) || code === 47 || code === 62 || code === 61 || code === 60 || code === 34 || code === 39 || Number.isNaN(code);

/** One part of an Office file as a tree. Security: a DOCTYPE is refused, so no entity is ever defined or fetched; the
 * depth limit lets a caller walk the tree with plain recursion. Throws XmlRefused. */
export function readOfficeXml(bytes: Uint8Array, limits: XmlLimits): XmlNode {
  const source = decodeBytes(bytes);
  type Scope = ReadonlyMap<string, string>;
  type Open = { name: string; attrs: Readonly<Record<string, string>>; children: XmlNode[]; text: string };
  const top: Open = { name: "", attrs: NO_ATTRS, children: [], text: "" };
  const stack: Array<{ node: Open; tag: string; scope: Scope }> = [{ node: top, tag: "", scope: new Map() }];
  let at = 0, elements = 0, attributes = 0;
  const find = (needle: string, from: number): number => {
    const found = source.indexOf(needle, from);
    if (found < 0) throw malformed("The XML ends too early.");
    return found;
  };
  const skipSpace = () => { while (space(source.charCodeAt(at))) at++; };
  const readName = (): string => {
    const start = at;
    while (!nameEnds(source.charCodeAt(at))) at++;
    if (at === start) throw malformed("The XML has a broken tag.");
    return source.slice(start, at);
  };
  const qualified = (tag: string, scope: Scope, attribute: boolean): string => {
    const colon = tag.indexOf(":");
    if (colon < 0 && attribute) return tag;
    const prefix = colon < 0 ? "" : tag.slice(0, colon);
    const known = scope.get(prefix) ?? prefix;
    return known ? `${known}:${tag.slice(colon + 1)}` : tag;
  };

  while (at < source.length) {
    const current = stack[stack.length - 1]!;
    const open = source.indexOf("<", at);
    if (open !== at) current.node.text += decode(source.slice(at, open < 0 ? source.length : open));
    if (open < 0) break;
    at = open + 1;
    if (source.startsWith("!--", at)) { at = find("-->", at + 3) + 3; continue; }
    if (source.startsWith("![CDATA[", at)) {
      const end = find("]]>", at + 8);
      current.node.text += source.slice(at + 8, end);
      at = end + 3;
      continue;
    }
    if (source[at] === "!") throw malformed("The XML has a document type.");
    if (source[at] === "?") { at = find("?>", at) + 2; continue; }
    if (source[at] === "/") {
      at++;
      const tag = readName();
      skipSpace();
      if (stack.length === 1 || tag !== current.tag || source[at] !== ">") throw malformed("The XML has tags that do not match.");
      at++;
      stack.pop();
      continue;
    }

    if (++elements > limits.elements) throw new XmlRefused("too-big", "The XML has too many elements.");
    if (elements % TICK_ELEMENTS === 0) limits.tick();
    const tag = readName();
    const raw: Array<[string, string]> = [];
    let scope = current.scope;
    for (;;) {
      const before = at;
      skipSpace();
      if (source[at] === ">" || source[at] === "/") break;
      if (at === before) throw malformed("The XML has a broken tag.");
      const name = readName();
      skipSpace();
      if (source[at++] !== "=") throw malformed("The XML has a broken attribute.");
      skipSpace();
      const quote = source[at++];
      if (quote !== '"' && quote !== "'") throw malformed("The XML has a broken attribute.");
      const end = find(quote, at);
      const value = decode(source.slice(at, end));
      at = end + 1;
      if (name === "xmlns" || name.startsWith("xmlns:")) {
        if (scope === current.scope) scope = new Map(scope);
        (scope as Map<string, string>).set(name.slice(6), NAMESPACES.get(value) ?? (value ? "?" : ""));
      } else raw.push([name, value]);
      if (raw.length > 200 || scope.size > 200 || ++attributes > limits.elements * 2) throw new XmlRefused("too-big", "The XML has too many attributes.");
    }
    const closed = source[at] === "/";
    if (closed) at++;
    if (source[at++] !== ">") throw malformed("The XML has a broken tag.");
    let attrs = NO_ATTRS;
    if (raw.length) {
      const own = Object.create(null) as Record<string, string>;
      for (const [name, value] of raw) own[qualified(name, scope, true)] = value;
      attrs = own;
    }
    const node: Open = { name: qualified(tag, scope, false), attrs, children: [], text: "" };
    current.node.children.push(node);
    if (closed) continue;
    if (stack.length > limits.depth) throw new XmlRefused("too-big", "The XML is nested too deeply.");
    stack.push({ node, tag, scope });
  }
  if (stack.length !== 1 || top.children.length !== 1 || top.text.trim()) throw malformed("The XML is not one whole document.");
  return top.children[0]!;
}

export const xmlChild = (node: XmlNode | undefined, name: string): XmlNode | undefined => node?.children.find((one) => one.name === name);
export const xmlChildren = (node: XmlNode | undefined, name: string): XmlNode[] => node?.children.filter((one) => one.name === name) ?? [];
