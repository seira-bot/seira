import type { ReactNode } from "react";
import { openExternalLink } from "@/lib/app-links";

/** A link to a page outside Seira: the desktop app opens it in the person's own browser. */
export function OutsideLink({ href, className, children, ...data }: { href: string; className: string; children: ReactNode; [data: `data-${string}`]: string }) {
  return <a {...data} href={href} target="_blank" rel="noopener noreferrer" className={className} onClick={(event) => {
    if (window.ogb?.openExternal) { event.preventDefault(); void openExternalLink(href); }
  }}>{children}</a>;
}
