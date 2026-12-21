import { createContext, use, type ComponentProps, type Ref } from "react";

/** True inside Panel's pane 4, which is the one `aside` on the right. */
export const InPanelSidePane = createContext(false);

/** The outer element of a side panel: its own `aside` landmark, or a plain box inside pane 4 so landmarks never nest. */
export function SidePaneRoot(props: ComponentProps<"aside">) {
  const { "aria-label": label, ref, ...rest } = props;
  return use(InPanelSidePane)
    ? <div ref={ref as Ref<HTMLDivElement> | undefined} {...rest} />
    : <aside ref={ref} aria-label={label} {...rest} />;
}
