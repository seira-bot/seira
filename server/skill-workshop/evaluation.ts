import type { WorkshopAction, WorkshopEvaluation } from "../../shared/skill-workshop.ts";

type Cases = Extract<WorkshopAction, { action: "evaluate" }>["cases"];

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function includesTerm(text: string, term: string): boolean {
  const word = /[\p{L}\p{N}]/u;
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
    if (word.test(term[0]!) && word.test(text[i - 1] ?? "")) continue;
    if (word.test(term.at(-1)!) && word.test(text[i + term.length] ?? "")) continue;
    return true;
  }
  return false;
}

export function evaluate(cases: Cases): WorkshopEvaluation {
  const inputs = new Set<string>();
  const regressions: string[] = [];
  let baselinePassed = 0;
  let candidatePassed = 0;
  let positive = false;
  let negative = false;
  let valid = true;
  for (const [index, sample] of cases.entries()) {
    const input = normalize(sample.input);
    const terms = sample.required.map(normalize);
    if (!input || inputs.has(input) || terms.some((term) => !term)) {
      valid = false;
      continue;
    }
    inputs.add(input);
    const before = normalize(sample.baseline);
    const after = normalize(sample.candidate);
    const checks = (text: string) => sample.shouldTrigger
      ? [Boolean(text), ...terms.map((term) => includesTerm(text, term))]
      : [!text];
    positive ||= sample.shouldTrigger && terms.length > 0;
    negative ||= !sample.shouldTrigger;
    const baseline = checks(before);
    const candidate = checks(after);
    if (baseline.every(Boolean)) baselinePassed++;
    if (candidate.every(Boolean)) candidatePassed++;
    if (baseline.some((pass, i) => pass && !candidate[i])) regressions.push("case-" + (index + 1));
  }
  return {
    baselinePassed, candidatePassed, total: cases.length, regressions,
    improved: valid && positive && negative && regressions.length === 0
      && candidatePassed === cases.length && candidatePassed > baselinePassed,
  };
}
