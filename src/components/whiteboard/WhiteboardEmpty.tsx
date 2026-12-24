import { t } from "@/lib/i18n";
import { SeiraCharacter } from "../seira-character";

/** An empty page, for a person who can only look. */
export function WhiteboardEmpty() {
  return (
    <div data-wb-empty className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
      <SeiraCharacter state="sleep" size={72} />
      <p className="text-[15px] leading-snug text-ink">{t("whiteboard.empty")}</p>
    </div>
  );
}
