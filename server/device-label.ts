const LABEL_MAX = 80;
/** Controls, direction marks, invisible fillers and code points that are not valid text (lone surrogates, noncharacters).
 * Joiners (U+200C, U+200D) and variation selectors stay inside a name: scripts and emoji need them. */
const HIDDEN_IN_LABEL = /[\p{Cc}\p{Cs}\p{Noncharacter_Code_Point}\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]|\u034f|[\u{e0100}-\u{e01ef}]/gu;
const SHOWN_IN_LABEL = /[\p{L}\p{N}\p{P}\p{S}]/u;
/** Nothing to attach to at the start (marks, joiners, variation selectors), and nothing to join at the end. */
const LOOSE_AT_START = /^(?:\s|\p{M}|\u200c|\u200d)+/u;
const LOOSE_AT_END = /(?:\s|\u200c|\u200d)+$/u;

/** Every rule below runs on the text that is stored, so a cut or a trim cannot bring back what an earlier step removed. */
const tidyLabel = (text: string) => text.replace(HIDDEN_IN_LABEL, "").normalize("NFC").replace(LOOSE_AT_START, "").replace(LOOSE_AT_END, "");

/** A device label for display only: who the device belongs to comes from the session's email and id, never from this text.
 * Empty when nothing a person can see is left. The cut is by whole characters, so it never splits an emoji.
 * Running it on its own result changes nothing. */
export function deviceLabel(value: string | undefined): string {
  const clean = tidyLabel(value ?? "");
  let cut = "";
  for (const character of clean) {
    if (cut.length + character.length > LABEL_MAX) break;
    cut += character;
  }
  const label = tidyLabel(cut);
  return SHOWN_IN_LABEL.test(label) ? label : "";
}
