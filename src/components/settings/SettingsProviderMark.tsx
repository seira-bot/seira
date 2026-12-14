import claude from "@/assets/settings/claude.svg";
import codex from "@/assets/settings/codex.webp";
import gemini from "@/assets/settings/gemini.png";
import type { InstanceInfo } from "@/state/store";
import { InstanceProviderMark } from "../ProviderIcons";

const marks = { claude, codex, gemini };

export function SettingsBrandMark({ brand, size = 16 }: { brand: keyof typeof marks; size?: number }) {
  return <img src={marks[brand]} width={size} height={size} alt="" aria-hidden="true" data-brand-mark={brand}
    className="inline-block shrink-0 object-contain" />;
}

export function SettingsProviderMark({ instance, size = 16, subtle }: {
  instance: Pick<InstanceInfo, "driverKind" | "icon">;
  size?: number;
  subtle?: boolean;
}) {
  if (!instance.icon) {
    switch (instance.driverKind) {
      case "claudeAgent": return <SettingsBrandMark brand="claude" size={size} />;
      case "codex": return <SettingsBrandMark brand="codex" size={size} />;
      case "geminiAgent": return <SettingsBrandMark brand="gemini" size={size} />;
    }
  }
  return <InstanceProviderMark instance={instance} size={size} subtle={subtle} />;
}
