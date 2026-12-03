// Slack writes a link as <https://example.com|label>. CommonMark reads it as an autolink with a "|" in the address
// (no space in the label), and GFM reads the address part as a bare link (a space in the label). Both come out broken.
// Only http and https links change. The label is plain text, and the address still goes through the link transform.

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

const SLACK_LINK = /^(https?:\/\/[^\s|<>]+)\|([^<>\n]+)$/;
const ADDRESS_WITH_BAR = /^https?:\/\/[^\s|<>]+\|/;

const linkTo = (url: string, label: string): MdNode => ({ type: "link", url, title: null, children: [{ type: "text", value: label }] });

function slackLink(raw: string): MdNode | null {
  const match = SLACK_LINK.exec(raw);
  const label = match?.[2]?.trim();
  return match && label ? linkTo(match[1]!, label) : null;
}

const onlyText = (node: MdNode | undefined): string | null => (
  node?.children?.length === 1 && node.children[0]?.type === "text" ? node.children[0].value ?? null : null
);

/** <https://example.com|label> written as one autolink: the source of the node starts with "<" and ends with ">". */
function fromAutolink(node: MdNode, source: string): MdNode | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const text = onlyText(node);
  if (node.type !== "link" || start === undefined || end === undefined || text === null) return null;
  return source[start] === "<" && source[end - 1] === ">" ? slackLink(text) : null;
}

/** "<", a bare link up to the first space of the label, then the rest of the label and ">". */
function fromSplitText(kids: MdNode[], at: number, source: string): { before: string; link: MdNode; after: string } | null {
  const [open, bare, rest] = [kids[at], kids[at + 1], kids[at + 2]];
  const text = onlyText(bare);
  const start = bare?.position?.start.offset;
  if (open?.type !== "text" || !open.value?.endsWith("<") || bare?.type !== "link" || text === null || start === undefined) return null;
  if (source[start] === "<" || !ADDRESS_WITH_BAR.test(text) || rest?.type !== "text") return null;
  const close = rest.value?.indexOf(">") ?? -1;
  if (close < 0) return null;
  const link = slackLink(text + rest.value!.slice(0, close));
  return link ? { before: open.value.slice(0, -1), link, after: rest.value!.slice(close + 1) } : null;
}

/** Rewrites Slack link markup in the tree. `source` is the Markdown text the tree came from. */
export function linkSlackMarkup(tree: MdNode, source: string): void {
  const visit = (node: MdNode) => {
    const kids = node.children;
    if (!kids || node.type === "link") return;
    const next: MdNode[] = [];
    for (let at = 0; at < kids.length; at++) {
      const kid = kids[at]!;
      const split = fromSplitText(kids, at, source);
      if (split) {
        if (split.before) next.push({ type: "text", value: split.before });
        next.push(split.link);
        if (split.after) next.push({ type: "text", value: split.after });
        at += 2;
        continue;
      }
      const autolink = fromAutolink(kid, source);
      if (autolink) next.push(autolink);
      else {
        visit(kid);
        next.push(kid);
      }
    }
    node.children = next;
  };
  visit(tree);
}
