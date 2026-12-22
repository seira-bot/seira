import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";

import { t } from "@/lib/i18n";
import { IMAGE_ZOOM_MAX, IMAGE_ZOOM_MIN } from "@/lib/image-viewer-zoom";

export function ImageViewerZoomControls({
  scale,
  onZoomIn,
  onZoomOut,
  onFit,
}: {
  scale: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
}) {
  const percent = Math.round(scale * 100);
  const canZoomOut = scale > IMAGE_ZOOM_MIN + 0.01;
  const canZoomIn = scale < IMAGE_ZOOM_MAX - 0.01;
  const buttonClass =
    "flex size-9 items-center justify-center rounded-lg text-white/65 hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-white/65";

  return (
    <div className="flex items-center gap-0.5 border-r border-white/10 pr-2 mr-1" role="group" aria-label={t("attach.zoomControls")}>
      <button
        type="button"
        onClick={onZoomOut}
        disabled={!canZoomOut}
        aria-label={t("attach.zoomOut")}
        title={t("attach.zoomOut")}
        data-zoom-action="out"
        className={buttonClass}
      >
        <ZoomOut size={17} />
      </button>
      <button
        type="button"
        onClick={onFit}
        aria-label={t("attach.zoomFit")}
        title={t("attach.zoomFit")}
        data-zoom-action="fit"
        className="flex h-9 min-w-[3.25rem] items-center justify-center gap-1 rounded-lg px-1.5 text-[11px] font-medium tabular-nums text-white/75 hover:bg-white/10 hover:text-white"
      >
        {scale > IMAGE_ZOOM_MIN + 0.01 ? `${percent}%` : <><Maximize2 size={13} /><span>{t("attach.zoomFitShort")}</span></>}
      </button>
      <button
        type="button"
        onClick={onZoomIn}
        disabled={!canZoomIn}
        aria-label={t("attach.zoomIn")}
        title={t("attach.zoomIn")}
        data-zoom-action="in"
        className={buttonClass}
      >
        <ZoomIn size={17} />
      </button>
    </div>
  );
}
