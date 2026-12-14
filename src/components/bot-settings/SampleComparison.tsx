import { useState } from "react";

import { t } from "@/lib/i18n";
import type { WorkshopAction, WorkshopEvaluation } from "../../../shared/skill-workshop";

type Cases = Extract<WorkshopAction, { action: "evaluate" }>["cases"];

export function SampleComparison({ evaluate, onChange }: {
  evaluate: (cases: Cases) => Promise<WorkshopEvaluation | undefined>;
  onChange: (result: WorkshopEvaluation | undefined) => void;
}) {
  const [cases, setCases] = useState<Cases>([true, false].map((shouldTrigger) => ({
    input: "", shouldTrigger, required: [], baseline: "", candidate: "",
  })));
  const [phrases, setPhrases] = useState("");
  const terms = phrases.split("\n").map((phrase) => phrase.trim()).filter(Boolean);
  const valid = terms.length && cases.every((sample) => sample.input.trim()) && cases[0].input.trim() !== cases[1].input.trim();
  const compare = async () => {
    const result = await evaluate(cases.map((sample) => sample.shouldTrigger ? { ...sample, required: terms } : sample));
    onChange(result);
  };
  const field = "block w-full rounded-lg border border-hairline bg-inset p-2 text-ink";
  return (
    <div className="space-y-3">
      <p>{t("skills.learning.sampleHint")}</p>
      {cases.map((sample, index) => (
        <fieldset key={index} className="min-w-0 space-y-2">
          <legend className="font-medium text-ink">{t(sample.shouldTrigger ? "skills.learning.match" : "skills.learning.miss")}</legend>
          {!sample.shouldTrigger && <p>{t("skills.learning.missHint")}</p>}
          {(["input", "baseline", "candidate"] as const).map((key) => (
            <label key={key} className="block">{t(`skills.learning.${key}`)}
              <textarea dir="auto" rows={2} value={sample[key]} className={field}
                onChange={(event) => {
                  onChange(undefined);
                  setCases(cases.map((item, i) => i === index ? { ...item, [key]: event.target.value } : item));
                }} />
            </label>
          ))}
          {sample.shouldTrigger && <label className="block">{t("skills.learning.phrases")}
            <textarea dir="auto" rows={2} className={field} value={phrases}
              onChange={(event) => { onChange(undefined); setPhrases(event.target.value); }} />
          </label>}
        </fieldset>
      ))}
      <button type="button" disabled={!valid} className="ui-button ui-button-md touch:min-h-10"
        onClick={() => void compare()}>{t("skills.learning.compare")}</button>
    </div>
  );
}
