import { useStore } from "@/state/store";
import { cloudSells } from "@/lib/cloud-sale";
import { t } from "@/lib/i18n";
import { ASK_PRIMARY_BUTTON } from "../AskCard";

/** Why a page got no link, with the step that helps: signing in to Seira, or more pages. `onLeave` runs before that step
 * opens elsewhere in the app. */
export function PublishRefusal({ text, signIn, upgrade, onLeave }: { text: string; signIn?: boolean; upgrade?: boolean; onLeave?: () => void }) {
  const { dispatch } = useStore();
  const account = window.ogb?.cloudAccount && !window.ogb.remoteClient?.active;
  return (
    <div role="alert" className="flex items-center gap-2 rounded-2xl bg-inset px-3 py-2 text-[13px] text-ink-secondary">
      <span dir="auto" className="min-w-0 flex-1">{text}</span>
      {upgrade && account && cloudSells() && (
        <button type="button" className={ASK_PRIMARY_BUTTON} onClick={() => { onLeave?.(); dispatch({ type: "openCloudAdd", source: "app_pages" }); }}>{t("chat.page.morePages")}</button>
      )}
      {signIn && account && (
        <button type="button" className={ASK_PRIMARY_BUTTON} onClick={() => { onLeave?.(); dispatch({ type: "toggleAppSettings", open: true, section: "account" }); }}>{t("accounts.signIn")}</button>
      )}
    </div>
  );
}
