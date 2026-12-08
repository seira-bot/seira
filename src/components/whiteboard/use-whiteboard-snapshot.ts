import { useEffect, useState, useSyncExternalStore } from "react";

import type { WhiteboardBox } from "../../../shared/whiteboard";
import { readSkin, SKIN_MODE, subscribeSkin } from "@/lib/skins";

/** A page with more elements than this in view is drawn as one picture while it is panned. */
export const OVERVIEW_ELEMENTS = 400;
const WAIT_MS = 1_500;

export interface PageSnapshot {
  url: string;
  box: WhiteboardBox;
  seq: number;
}

/** The server's picture of a large page, kept for the `seq` it was made for. It loads after the page has been still for
 * a while, and only for a page with more than `OVERVIEW_ELEMENTS` elements. Nothing loads for a small page. */
export function useWhiteboardSnapshot(boardId: string, page: string, seq: number, count: number): PageSnapshot | null {
  const mode = useSyncExternalStore(subscribeSkin, () => SKIN_MODE[readSkin()], () => "dark" as const);
  const [snapshot, setSnapshot] = useState<PageSnapshot | null>(null);
  const wanted = count > OVERVIEW_ELEMENTS;

  useEffect(() => {
    if (!wanted || page === "") return;
    let alive = true;
    const timer = setTimeout(() => {
      fetch(`/api/whiteboards/${encodeURIComponent(boardId)}/pages/${encodeURIComponent(page)}/svg?theme=${mode}`)
        .then((response) => (response.ok ? response.text() : Promise.reject(new Error("svg"))))
        .then(async (svg) => {
          const view = /<svg[^>]*\sviewBox="(-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)"/.exec(svg);
          if (!view) return;
          const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
          const image = new Image();
          image.src = url;
          await image.decode().catch(() => undefined);
          if (!alive) { URL.revokeObjectURL(url); return; }
          setSnapshot({ url, box: { x: Number(view[1]), y: Number(view[2]), w: Number(view[3]), h: Number(view[4]) }, seq });
        })
        .catch(() => undefined);
    }, WAIT_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [boardId, page, seq, mode, wanted]);

  useEffect(() => () => { if (snapshot) URL.revokeObjectURL(snapshot.url); }, [snapshot]);

  return wanted && snapshot !== null && snapshot.seq === seq ? snapshot : null;
}
