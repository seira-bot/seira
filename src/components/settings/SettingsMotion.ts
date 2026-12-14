import { useLayoutEffect, useRef, type RefObject } from "react";
import { useMediaQuery } from "@/lib/use-media-query";
import type { SettingsPageId } from "./settings-index";

const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

export function useSettingsMotion(dialog: RefObject<HTMLElement | null>, page: SettingsPageId, narrow: boolean, showList: boolean) {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const previous = useRef({ page, narrow, showList, offset: 0 });

  useLayoutEffect(() => {
    const from = previous.current;
    const to = { page, narrow, showList, offset: 0 };
    previous.current = to;
    const root = dialog.current;
    if (!root?.animate || from.narrow !== narrow || (from.page === page && from.showList === showList)) return;
    if (reduced || document.documentElement.dataset.reducedMotion === "true") return;

    const animations = new Set<Animation>();
    const play = (node: Element, frames: Keyframe[], duration: number, delay = 0) => {
      const animation = node.animate(frames, { easing: EASE, duration, delay, fill: "backwards" });
      animations.add(animation);
      const remove = () => { animations.delete(animation); };
      void animation.finished.then(remove, remove);
      return animation;
    };
    const enter = (node: Element, transform: string, duration: number, delay = 0) =>
      play(node, [{ opacity: 0.28, transform }, { opacity: 1, transform: "none" }], duration, delay);

    const nav = root.querySelector("nav");
    const marker = nav?.querySelector<HTMLElement>("[data-settings-indicator]");
    const origin = nav?.querySelector<HTMLElement>(`[data-settings-page="${from.page}"]`);
    let distance = 0;
    let slide: Animation | undefined;
    if (marker && origin && !narrow) {
      const start = origin.getBoundingClientRect();
      const end = marker.getBoundingClientRect();
      distance = start.top - end.top + (start.height - end.height) / 2 + from.offset;
      if (Math.abs(distance) > 0.5) {
        slide = play(marker, [
          { transform: `translateY(${distance}px)`, opacity: 0.32 },
          { opacity: 0.32, offset: 0.9 },
          { transform: "none", opacity: 1 },
        ], 300);
      }
    }

    const dir = narrow && getComputedStyle(root).direction === "rtl" ? -1 : 1;
    if (nav && showList) enter(nav, `translateX(${-16 * dir}px)`, 300);
    const header = root.querySelector("[data-settings-header]");
    if (header) enter(header, "translateY(4px)", 260, narrow ? 0 : 55);
    const body = root.querySelector("[data-settings-page-body]");
    const transform = narrow ? `translateX(${20 * dir}px)` : `translateY(${distance > 0 ? -16 : 16}px)`;
    if (body) {
      for (const [index, group] of [...body.children].entries()) {
        enter(group, transform, 300, (narrow ? 0 : 110) + Math.min(index, 3) * 32);
      }
    }

    const cancel = () => { for (const animation of animations) animation.cancel(); };
    const preference = new MutationObserver(() => {
      if (document.documentElement.dataset.reducedMotion === "true") cancel();
    });
    preference.observe(document.documentElement, { attributes: true, attributeFilter: ["data-reduced-motion"] });
    return () => {
      const progress = slide?.effect?.getComputedTiming().progress ?? 1;
      to.offset = distance * (1 - progress);
      preference.disconnect();
      cancel();
    };
  }, [dialog, page, narrow, showList, reduced]);
}
