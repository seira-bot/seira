export type AnnoyanceSignal = "profanity" | "exasperation" | "correction" | "repetition" | "blame";

export type AnnoyanceSignals = Record<AnnoyanceSignal, number>;

type SignalPatterns = Record<AnnoyanceSignal, RegExp>;

const phrases = (...alternatives: string[]) => new RegExp(`\\b(?:${alternatives.join("|")})\\b`, "gu");

const SENTENCE_START = String.raw`(?<=(?:^|[.!?\n]) ?)`;
const SENTENCE_BREAK = String.raw`(?= ?(?:[,.!?\n]|$))`;
const NOT_CONDITIONAL = String.raw`(?<!\b(?:kalau|kalo|klo|jika|bila|if|when|in case) (?:[\w']{1,20} )?)`;

const ID_YOU = "(?:kamu|kau|lu|lo|elu|elo|anda|bot(?:nya)?)";
const ID_I = "(?:saya|aku|gue|gua|gw)";
const ID_NOT = "(?:nggak|ngga|enggak|engga|gak|ga|gk|tidak|tdk|belum|blm)";
const ID_ALREADY = "(?:sudah|sdh|udah|udh|dah)";
const ID_BROKEN = "(?:salah|error|gagal|rusak)";

const INDONESIAN: SignalPatterns = {
  profanity: phrases(
    `(?:anjing|cok|asu|tai)${SENTENCE_BREAK}`,
    "anjing (?:lah|emang)",
    "anjg|anjrit|bangsat|bgst|brengsek|kampret|keparat|goblo[kg]|gblk|tolol|bego|kontol|memek|ngentot|jancok|jancuk",
  ),
  exasperation: phrases("duh|astaga|had(?:e|eu|o)h{1,2}|haduh{1,2}|(?:capek|cape|ampun) deh|kesel|kesal|muak"),
  correction: phrases(
    `${SENTENCE_START}salah{1,2}(?:${SENTENCE_BREAK}| (?:lagi|woi|dong))`,
    `${SENTENCE_START}bukan (?:itu|gitu|begitu)`,
    `${SENTENCE_START}${ID_NOT} (?:gitu|begitu)`,
    `bukan (?:itu|gitu|begitu) (?:maksud|yang ${ID_I})`,
    `ngaco|ngawur|${ID_NOT} (?:masuk akal|nyambung)`,
  ),
  repetition: phrases(
    `${NOT_CONDITIONAL}(?:kan|tadi) ${ID_ALREADY} (?:${ID_I} )?(?:bilang|dibilang(?:in)?|kasih tau|jelasin|minta)`,
    `${NOT_CONDITIONAL}${ID_ALREADY} (?:(?:ber)?kali[- ]?kali|${ID_I} bilang|dibilang(?:in)?)`,
    "berapa kali|harus diulang",
    `${NOT_CONDITIONAL}masih (?:aja )?(?:${ID_NOT} (?:bisa|jalan|muncul|bener|benar|berubah)|${ID_BROKEN}|sama(?: aja)?)`,
    `${NOT_CONDITIONAL}${ID_BROKEN} (?:lagi|terus|mulu)`,
  ),
  blame: phrases(
    `(?:kenapa|knp|kok) (?:${ID_YOU} )?(?:malah|jadi (?:rusak|error|hilang|ilang)|dihapus|diubah)`,
    `${ID_YOU} (?:ini )?(?:${ID_NOT} (?:ngerti|paham|baca|dengerin|ngerjain)|lupa|malah|salah(?! satu)|selalu (?:salah|lupa))`,
    "siapa (?:yang )?(?:suruh|nyuruh)",
    "(?:gimana|apaan|ngapain) sih(?! cara)",
    "jangan (?:ngarang|ngasal|sotoy)",
  ),
};

const EN_NOT_DONE = "(?:didn't|did not|don't|do not|never)";
const EN_BROKEN = "(?:broken|wrong|failing|crashing)";

const ENGLISH: SignalPatterns = {
  profanity: phrases(
    "fuck(?:ing|ed)?(?! (?:yes|yeah))|wtf|ffs|bullshit|(?<!holy )shit|(?:god ?)?dammit|damn it|asshole|piece of crap",
  ),
  exasperation: phrases(
    "ugh|argh|sigh",
    "are you kidding(?: me)?|for (?:god's|heaven's|fuck's) sake|i give up",
    "this is (?:so |really |getting )?(?:frustrating|annoying|ridiculous)",
    "(?:i'm|im|i am) (?:so |getting |really )?(?:annoyed|frustrated|fed up|sick of)",
  ),
  correction: phrases(
    `${SENTENCE_START}wrong(?:${SENTENCE_BREAK}| (?:again|file|one))`,
    `${SENTENCE_START}(?:no,? )?(?:that's|that is|this is) (?:wrong|not (?:it|right|correct))`,
    `${SENTENCE_START}no,? not (?:that|this|like that)`,
    "not what i (?:asked|wanted|meant|said)",
    "(?:that|this) makes no sense",
  ),
  repetition: phrases(
    "i (?:already|just) (?:told you|said|asked|explained)|i(?:'ve| have) (?:already )?told you|already told you",
    "how many times (?:do|must|have|did) i",
    "for the (?:second|third|fourth|fifth|tenth|hundredth|last|\\d+(?:nd|rd|th)) time",
    `${NOT_CONDITIONAL}still (?:not (?:working|fixed|right)|(?:doesn't|does not|isn't|won't|can't) (?:work|working|fixed|run|open|load|show)|${EN_BROKEN}|the same (?:error|problem|bug|issue))`,
    `${NOT_CONDITIONAL}(?:${EN_BROKEN}|failed|fails|same error|not working) again`,
  ),
  blame: phrases(
    `(?<!\\bif )you ${EN_NOT_DONE} (?:even )?(?:read|listen|understand|follow|check|test)`,
    "(?<!\\b(?:can|could|will|would|if|should) )you (?:keep|kept) (?:break|chang|delet|remov|ignor|forget|mak|do|gett)ing",
    "you (?:just )?(?:broke|ruined|messed up|ignored|misunderstood) (?:it|my|the|this|that|everything|me)",
    "why (?:did|would) you (?:even )?(?:delete|remove|change|break|touch|ignore|do that)",
    "who (?:told|asked) you|what are you doing|are you even",
    "stop (?:guessing|making (?:things|stuff|it) up)",
  ),
};

const CODE_FENCE = /(```|~~~)[\s\S]*?(?:\1|$)/gu;
const INLINE_CODE = /`[^`\n]*`/gu;
const LINK = /(?:https?:\/\/|\bwww\.)[^\s<>)\]]+/giu;
const QUOTED_LINE = /^[^\S\n]*>.*$/gmu;

/** The text without code, links and quoted lines, which are often someone else's words. */
export function ownProse(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .replace(CODE_FENCE, "\n")
    .replace(INLINE_CODE, " ")
    .replace(LINK, " ")
    .replace(QUOTED_LINE, "");
}

function normalize(text: string): string {
  return ownProse(text)
    .toLowerCase()
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/(\p{L})\1{2,}/gu, "$1")
    .replace(/[^\S\n]+/gu, " ")
    .trim();
}

/**
 * Counts signs that the writer of a message is annoyed, in English and Indonesian together.
 * An estimate only: it misses annoyance that has no marker word, and it cannot tell a complaint
 * about the bot from a report about something else.
 */
export function annoyanceSignals(text: string): AnnoyanceSignals {
  const prose = normalize(text);
  const count = (signal: AnnoyanceSignal) =>
    [INDONESIAN, ENGLISH].reduce((total, patterns) => total + (prose.match(patterns[signal])?.length ?? 0), 0);
  return {
    profanity: count("profanity"),
    exasperation: count("exasperation"),
    correction: count("correction"),
    repetition: count("repetition"),
    blame: count("blame"),
  };
}
