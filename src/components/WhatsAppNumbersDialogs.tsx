import { useMemo, useState } from "react";

import { useWhatsAppChats } from "@/lib/whatsapp-chats";
import { useWhatsAppImports, type WhatsAppImportsControls } from "@/lib/whatsapp-imports";
import { useWhatsAppLink, whatsappSetupBots, whatsappSetupDepartments } from "@/lib/whatsapp-link";
import type { WhatsAppNumbersControls } from "@/lib/whatsapp-numbers";
import { WhatsAppImportCards } from "./WhatsAppImportCards";
import { WhatsAppLinkDialog } from "./WhatsAppLinkDialog";
import { WhatsAppNumbersPage } from "./WhatsAppNumbersPage";

/** What the Link a number dialog links: a new number, or the signed out one `again`. */
export interface WhatsAppLinking {
  again?: { id: string; name: string };
}

interface WhatsAppPeople {
  bots: readonly { id: string; name: string; section?: string; movedTo?: unknown }[];
  /** The names of the departments. */
  sections: readonly string[];
}

/** The page with the linked numbers, and the dialog that links one. */
export function WhatsAppNumbersDialogs({ open, first, onOpen, linking, onLinking, numbers, imports, bots, sections }: WhatsAppPeople & {
  open: boolean;
  /** The id of the number that the page opens on. */
  first?: string;
  onOpen: (open: boolean) => void;
  linking: WhatsAppLinking | null;
  onLinking: (linking: WhatsAppLinking | null) => void;
  numbers: WhatsAppNumbersControls;
  imports: WhatsAppImportsControls;
}) {
  const setupBots = useMemo(() => whatsappSetupBots(bots), [bots]);
  const departments = useMemo(() => whatsappSetupDepartments(bots, sections), [bots, sections]);
  const people = useMemo(() => ({ bots: setupBots, departments }), [setupBots, departments]);
  const link = useWhatsAppLink(linking !== null, setupBots, departments, linking?.again?.id);
  const chats = useWhatsAppChats(bots, numbers.numbers);
  return (
    <>
      <WhatsAppNumbersPage
        open={open}
        {...(first === undefined ? {} : { first })}
        people={people}
        controls={{ ...numbers, ...chats }}
        notice={<WhatsAppImportCards imports={imports.imports} onClose={imports.close} />}
        suspended={linking !== null}
        onLink={(again) => onLinking(again ? { again } : {})}
        onClose={() => onOpen(false)}
      />
      <WhatsAppLinkDialog
        open={linking !== null}
        link={link}
        onClose={() => onLinking(null)}
        again={linking?.again?.name}
        onDone={() => {
          imports.refresh();
          onLinking(null);
          onOpen(true);
        }}
      />
    </>
  );
}

/** The page of one number, opened from a place that is not the WhatsApp card. */
export function WhatsAppNumberWindow({ first, numbers, onClose, ...people }: WhatsAppPeople & {
  first: string;
  numbers: WhatsAppNumbersControls;
  onClose: () => void;
}) {
  const [linking, setLinking] = useState<WhatsAppLinking | null>(null);
  const imports = useWhatsAppImports(true);
  return <WhatsAppNumbersDialogs open first={first} onOpen={(open) => !open && onClose()} linking={linking} onLinking={setLinking} numbers={numbers} imports={imports} {...people} />;
}
