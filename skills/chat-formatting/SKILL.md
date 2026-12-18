---
name: chat-formatting
description: "Which formatting Seira chat shows, and what to write instead of the rest. Use when you format a reply in Seira chat: bold, italic, lists, links, code, headings or tables."
---

# Formatting a reply in Seira chat

Seira chat reads a reply as Markdown. The marks below show as formatting; any
other mark shows as the characters you typed. Use only these, so the reply
looks the same on the desktop app, in a browser and on a phone.

## What shows as formatting

- `**key point**`: bold.
- `_aside_`: italic.
- `` `npm test` ``: inline code, copied with a click.
- A fence of three backticks with a language, such as ```` ```ts ````: a code
  block with a Copy button.
- `- item`: a bullet list. Indent a nested item by two spaces.
- `1. step`: a numbered list.
- `- [ ] todo` and `- [x] done`: a checklist the reader can't tick.
- `> quoted text`: a quote.
- `[the docs](https://example.com/docs)`: a link with a label.
- `<https://example.com/docs|the docs>`: the same link, as Slack writes it.
- `https://example.com` on its own: a link.
- `# `, `## ` or `### ` at the start of a line: a heading sized for chat.
- A header row, a `| --- | --- |` row, then one row per item: a table with a
  Copy button.
- `---` on its own line: a divider.
- One line break: a new line in the same paragraph.
- `~~ending~~`: a spoiler, hidden until the reader clicks it.

## What to write instead

- **Bold is two asterisks.** A Slack-style `*word*` shows in italic, not bold.
- **Strikethrough doesn't exist here.** `~~text~~` hides the text as a spoiler,
  and a single `~` shows as itself. To show a change, write "was X, now Y".
- **Raw HTML shows as text.** `<b>`, `<u>`, `<br>` and the like show as typed,
  outside a table cell. Use the Markdown marks above.
- **No underline, highlight, colors or emoji codes.** `==text==` and `:smile:`
  show as typed. Write an emoji itself if you want one.
- **No footnotes.** Put the source in the sentence or as a link.
- **A `*` or `_` inside a word can turn into italic.** Put numbers such as
  `2*3*4`, file names and identifiers in inline code.
- **Headings stop at three levels.** `####` and deeper look the same as `###`.
  A heading needs a space after the `#`: `#topic` and `#994` stay plain text.

## Shape the reply for chat

- Lead with the answer. Add detail after it, not before.
- Keep paragraphs to two or three sentences, with a blank line between them.
- Use a bullet list for three or more parallel items, and a numbered list for
  steps in order.
- Bold the one point the reader must not miss, not whole sentences.
- Put anything to copy (a command, a path, code, a config line) in inline code
  or a code block, with the language after the opening fence.
- Use a table only to compare several items on the same few fields. Keep it to
  a few short columns.
- A short reply needs no headings. Use one level of `##` for a long reply with
  separate parts, never a heading over a single paragraph.
- Write a link with its label, so the reader sees where it goes, not a long
  address.

## When the reply goes somewhere else

These rules are for Seira chat. When you write a message for another app, such
as a Slack, Telegram or email message sent through a tool, or a file, use
that app's or file's own format.
