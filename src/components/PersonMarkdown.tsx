import { Fragment, useMemo, type ReactNode } from "react";

import { parseFenceInfo } from "@/lib/code-block";
import { mentionRanges, type EveryoneTags, type MentionPeer } from "@/lib/mentions";
import { personBlocks, personInline, type PersonBlock, type PersonInline, type PersonListItem } from "@/lib/person-markdown";
import { threadRefRanges } from "@/lib/thread-refs";
import { chatUrlTransform, MarkdownLink, Spoiler } from "./ChatMarkdown";
import { CodeBlock } from "./CodeBlock";
import { InlineCode } from "./InlineCode";
import { MentionGroupChips } from "./MentionText";
import { ThreadRefText, useThreadRefs } from "./ThreadRefs";

interface Tags {
  peers?: readonly MentionPeer[];
  everyone?: EveryoneTags;
}

function Inline({ text, ...tags }: Tags & { text: string }) {
  const { threads, currentBotId } = useThreadRefs();
  const { peers, everyone } = tags;
  const parts = useMemo(() => personInline(text, [
    ...threadRefRanges(text, threads, currentBotId),
    ...(peers ? mentionRanges(text, peers, everyone).map(({ start, end }): [number, number] => [start, end]) : []),
  ]), [text, threads, currentBotId, peers, everyone]);
  const draw = (part: PersonInline, key: number): ReactNode => {
    switch (part.kind) {
      case "text": return <ThreadRefText key={key} text={part.text} {...tags} />;
      case "code": return <InlineCode key={key}>{part.text}</InlineCode>;
      case "strong": return <strong key={key} className="font-semibold">{part.children.map(draw)}</strong>;
      case "emphasis": return <em key={key}>{part.children.map(draw)}</em>;
      case "spoiler": return <Spoiler key={key}>{part.children.map(draw)}</Spoiler>;
      case "link": return <MarkdownLink key={key} href={chatUrlTransform(part.url)}>{part.children.map(draw)}</MarkdownLink>;
    }
  };
  return <>{parts.map(draw)}</>;
}

/** What a person wrote, with the formats of the message box drawn and the rest as typed. A message without a code
 * block, quote or list adds no element of its own. */
export function PersonMarkdown({ text, ...tags }: Tags & { text: string }) {
  const blocks = useMemo(() => personBlocks(text), [text]);
  const inline = (value: string) => <Inline text={value} {...tags} />;
  // The line breaks between blocks collapse on screen. Search and quoting read them as the space between two words.
  const list = (items: readonly PersonListItem[]): ReactNode => (
    <ul className="list-disc space-y-1 ps-5 whitespace-normal">
      {items.map((item, index) => (
        <li key={index}>
          <div className="whitespace-pre-wrap text-start [unicode-bidi:plaintext]">{inline(item.text)}</div>{"\n"}
          {item.children.length > 0 && <div className="mt-1">{list(item.children)}</div>}
        </li>
      ))}
    </ul>
  );
  const draw = (all: readonly PersonBlock[]): ReactNode => all.map((block, index) => (
    <Fragment key={index}>
      {index > 0 && "\n"}
      {block.kind === "code" ? <div className="person-code skin-surface rounded-xl bg-[var(--color-app)] text-ink [&>*]:my-0"><CodeBlock code={block.code} {...fenceInfo(block.info)} /></div>
        : block.kind === "quote" ? <blockquote className="border-s-2 border-hairline ps-3 text-ink-secondary [&>*+*]:mt-2">{draw(block.blocks)}</blockquote>
          : block.kind === "list" ? list(block.items)
            : <div className="whitespace-pre-wrap text-start [unicode-bidi:plaintext]">{inline(block.text)}</div>}
    </Fragment>
  ));
  const only = blocks.length === 1 && blocks[0]!.kind === "text" ? blocks[0]!.text : null;
  return (
    <>
      {only !== null ? inline(only) : <div className="whitespace-normal [&>*+*]:mt-2">{draw(blocks)}</div>}
      {tags.peers && tags.everyone === "room" && <MentionGroupChips text={text} peers={tags.peers} />}
    </>
  );
}

function fenceInfo(info: string): { lang: string; initialWrap: boolean } {
  const [name = "", ...meta] = info.split(/\s+/);
  const { lang, wrap } = parseFenceInfo(name, meta.join(" "));
  return { lang, initialWrap: wrap };
}
