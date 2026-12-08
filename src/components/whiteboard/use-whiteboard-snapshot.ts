import { useEffect, useState, useSyncExternalStore } from "react";

import type { WhiteboardBox } from "../../../shared/whiteboard";
import { readSkin, SKIN_MODE, subscribeSkin } from "@/lib/skins";

/** A page with more elements than this in view is drawn as one picture while it is panned. */
export const OVERVIEW_ELEMENTS = 400;
const WAIT_MS = 1_500;
const BITMAP_MAX_SIDE = 4096;

/** The picture of a large page, drawn once into a PNG, so that panning moves a bitmap and does not paint the SVG again each frame.
 * Falls back to the SVG address when the browser cannot make the bitmap, for example above a canvas size limit. */
export async function rasterize(image: HTMLImageElement, box: WhiteboardBox, svgUrl: string): Promise<string> {
  try {
    const longest = Math.max(window.innerWidth, window.innerHeight);
    const side = Math.min(BITMAP_MAX_SIDE, Math.ceil(longest * (window.devicePixelRatio || 1) * 2));
    const ratio = side / Math.max(box.w, box.h);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(box.w * ratio));
    canvas.height = Math.max(1, Math.round(box.h * ratio));
    const context = canvas.getContext("2d");
    if (!context) return svgUrl;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return svgUrl;
    URL.revokeObjectURL(svgUrl);
    return URL.createObjectURL(blob);
  } catch {
    return svgUrl;
  }
}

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
          const svgUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
          const image = new Image();
          image.src = svgUrl;
          await image.decode().catch(() => undefined);
          const box = { x: Number(view[1]), y: Number(view[2]), w: Number(view[3]), h: Number(view[4]) };
          const url = alive ? await rasterize(image, box, svgUrl) : svgUrl;
          if (!alive) { URL.revokeObjectURL(url); return; }
          setSnapshot({ url, box, seq });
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
