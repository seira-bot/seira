import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { ServerPlans } from "@/types/ogb";
import { FIELD, PRIMARY_WIDE } from "./cloud-buy/parts";

const PLAN_ERROR: Record<string, LocaleKey> = {
  token: "serverCreate.fail.token", tokenReadOnly: "serverCreate.fail.tokenReadOnly", providerUnreachable: "serverCreate.fail.providerUnreachable",
};

/** "Create a server for me": the provider token is sent once to load the plans and is not kept on the page. */
export function ServerCreateForm({ email, setEmail, onStarted }: { email: string; setEmail: (value: string) => void; onStarted: () => void }) {
  const bridge = window.ogb?.serverInstall;
  const [token, setToken] = useState("");
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<LocaleKey | null>(null);
  const [plans, setPlans] = useState<ServerPlans | null>(null);
  const [location, setLocation] = useState("");
  const [plan, setPlan] = useState("");
  if (!bridge?.createPlans || !bridge.create) return null;

  const load = async () => {
    if (!token.trim() || loading) return;
    setLoading(true);
    setProblem(null);
    const answer = await bridge.createPlans!(token.trim()).catch(() => ({ error: "providerUnreachable" }));
    setToken("");
    setLoading(false);
    if ("error" in answer) { setProblem(PLAN_ERROR[answer.error] ?? "serverCreate.fail.provider"); return; }
    setPlans(answer);
    const first = answer.locations[0]?.name ?? "";
    setLocation(first);
    setPlan(answer.plans.find(item => first in item.prices)?.name ?? "");
  };
  const offered = plans ? plans.plans.filter(item => location in item.prices) : [];
  const ready = Boolean(plans && plan && location && email.trim());
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    if (await bridge.create!({ plan, location, email: email.trim() }).catch(() => false)) onStarted();
    else setProblem("serverCreate.fail.provider");
  };

  return <form data-server-create onSubmit={(event) => void create(event)} className="flex flex-col gap-4">
    <p className="text-[13px] text-ink-secondary">{t("serverCreate.lede", { app: productName() })}</p>
    {!plans && <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverCreate.token")}
        <input data-autofocus data-create-token type="password" value={token} onChange={(event) => setToken(event.target.value)} className={FIELD} autoComplete="off" spellCheck={false} />
      </label>
      <p className="whitespace-pre-line text-[12px] leading-4 text-ink-secondary">{t("serverCreate.tokenHelp")}</p>
      <div><button type="button" data-create-load disabled={!token.trim() || loading} onClick={() => void load()} className="ui-button ui-button-pill">
        {loading ? <span className="inline-flex items-center gap-2"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t("serverCreate.loading")}</span> : t("serverCreate.load")}
      </button></div>
    </div>}
    {problem && <p role="alert" data-create-problem className="text-[13px] text-danger">{t(problem)}</p>}
    {plans && <>
      <fieldset className="flex flex-col gap-2 text-[13px] text-ink">
        <legend className="mb-1 font-medium">{t("serverCreate.location")}</legend>
        {plans.locations.map(place => <label key={place.name} className="flex items-center gap-2">
          <input type="radio" name="create-location" data-create-location={place.name} checked={location === place.name}
            onChange={() => { setLocation(place.name); if (!plans.plans.find(item => item.name === plan && place.name in item.prices)) setPlan(plans.plans.find(item => place.name in item.prices)?.name ?? ""); }} />
          {place.city}{place.country ? ` (${place.country})` : ""}
        </label>)}
      </fieldset>
      <fieldset className="flex flex-col gap-2 text-[13px] text-ink">
        <legend className="mb-1 font-medium">{t("serverCreate.plan")}</legend>
        {offered.map(item => <label key={item.name} className="flex items-start gap-2">
          <input type="radio" name="create-plan" data-create-plan={item.name} checked={plan === item.name} onChange={() => setPlan(item.name)} className="mt-0.5" />
          <span className="flex flex-col">
            <span>{t("serverCreate.planLine", { cores: String(item.cores), memory: String(item.memory), disk: String(item.disk) })}</span>
            <span className="text-ink-secondary">{t(item.architecture === "arm" ? "serverCreate.priceArm" : "serverCreate.price", { price: Number(item.prices[location]).toFixed(2) })}</span>
          </span>
        </label>)}
      </fieldset>
      <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">{t("serverInstall.email", { app: productName() })}
        <input data-create-email type="email" value={email} onChange={(event) => setEmail(event.target.value)} className={FIELD} autoCapitalize="none" autoComplete="off" />
      </label>
      <p className="text-[12px] leading-4 text-ink-secondary">{t("serverCreate.cost")}</p>
      <div><button type="submit" data-create-start disabled={!ready} className={PRIMARY_WIDE}>{t("serverCreate.start")}</button></div>
    </>}
  </form>;
}
