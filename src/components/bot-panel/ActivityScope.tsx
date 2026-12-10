import { t } from "@/lib/i18n";
import type { ActivityScope } from "@/lib/activity-scope";
import { Segmented } from "./rows";

export function ActivityScopeToggle({ scope, onChange }: { scope: ActivityScope; onChange: (scope: ActivityScope) => void }) {
  return <div className="px-3.5 py-2">
    <Segmented<ActivityScope> attr="data-activity-scope" label={t("activity.panel.scope")} value={scope} onChange={onChange}
      options={[{ value: "thread", label: t("activity.panel.scopeThread") }, { value: "all", label: t("activity.panel.scopeAll") }]} />
  </div>;
}
