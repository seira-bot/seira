// The phone composer's round + (Composer.tsx): the + menu, with how the bot works in this chat as its last row.
import { useState, type ComponentProps } from "react";

import { t } from "@/lib/i18n";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { ComposerSetupSheet, useSetupWords, type ComposerSetupProps } from "./ComposerSetup";
import { PlaceIcon } from "./PlaceIcon";

type PhonePlusProps = Omit<ComponentProps<typeof ComposerPlusMenu>, "setup" | "circle">;

function PhonePlusWithSetup({ setup, ...rest }: PhonePlusProps & { setup: ComposerSetupProps }) {
  const [open, setOpen] = useState(false);
  const { place, words } = useSetupWords(setup);
  const row = words ? { label: words, note: t("composer.setup.title", { name: setup.bot.name }), icon: <PlaceIcon place={place} size={16} aria-hidden="true" />, onSelect: () => setOpen(true) } : undefined;
  return (
    <>
      <ComposerPlusMenu {...rest} setup={row} circle />
      {open && <ComposerSetupSheet {...setup} onClose={() => setOpen(false)} />}
    </>
  );
}

export function PhonePlus({ setup, ...rest }: PhonePlusProps & { setup?: ComposerSetupProps }) {
  return setup ? <PhonePlusWithSetup setup={setup} {...rest} /> : <ComposerPlusMenu {...rest} circle />;
}
