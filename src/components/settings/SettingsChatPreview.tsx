import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, ArrowUpRight, Eye, MessageCircle } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { formatTime } from "@/lib/clock-time";
import { cn } from "@/lib/cn";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { useInterfaceMode, type InterfaceMode } from "@/lib/interface-mode-core";
import { SIMPLE_ONLY } from "@/lib/simple-only";
import { useGroupByDepartment } from "@/lib/sidebar-preferences";
import { useShowThreadsChoice } from "@/lib/thread-preferences";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useColorUserBubbles } from "@/lib/user-bubble-preference";
import { userBubbleStyle } from "@/lib/user-bubble-tone";
import { useStore } from "@/state/store";
import { Layer } from "../Layer";
import { Select } from "../Select";
import { interfaceModeTitle, modeName } from "./InterfaceModePicker";
import { SettingsBrandMark } from "./SettingsProviderMark";
import { PreviewPortrait, previewCharacter, type PreviewBot } from "./SettingsChatPreviewPortrait";
import { DialogTitle } from "./SettingsDialog";
import { useSettingsShell } from "./settings-shell";
import "./SettingsChatPreview.css";

const EXAMPLES = {
  iris: { model: "Claude · Sonnet", brand: "claude", threads: ["calendar", "feedback"] },
  milo: { model: "Codex · GPT-5", brand: "codex", threads: ["issues", "release"] },
  kiri: { model: "Gemini · Flash", brand: "gemini", threads: ["notes", "research"] },
} as const;

type Thread = typeof EXAMPLES[PreviewBot]["threads"][number];
const BOT_IDS = Object.keys(EXAMPLES) as PreviewBot[];
const selectable = "flex min-w-0 cursor-pointer items-center gap-2 rounded-lg p-2 text-start text-[13px] leading-[18px] transition-colors duration-[120ms] hover:bg-ink/[0.06] aria-pressed:bg-accent/10 aria-pressed:font-medium aria-pressed:text-accent-text focus-visible:outline-2 focus-visible:outline-focus motion-reduce:transition-none";

function ThreadList({ bot, thread, choose, placement }: {
  bot: PreviewBot; thread: Thread; choose: (thread: Thread) => void; placement: "column" | "inline" | "compact" | "header";
}) {
  return (
    <div role="group" aria-label={t("task.list")} data-preview-threads={placement}
      className={cn("grid min-w-0 content-start gap-1",
        placement === "column" && "border-e border-edge bg-control p-3",
        placement === "compact" && "grid-cols-2 border-b border-edge bg-control p-2",
        placement === "inline" && "grid-cols-2 md:grid-cols-1 md:ps-2",
        placement === "header" && "grid-cols-2")}>
      {placement === "column" && <p className="px-2 py-1 text-[12px] font-medium text-ink-secondary">{t("task.list")}</p>}
      {EXAMPLES[bot].threads.map((key) => (
        <button key={key} type="button" className={cn(selectable, "min-h-8 touch:min-h-11")} aria-pressed={thread === key}
          data-preview-thread={key} onClick={() => choose(key)}>
          <MessageCircle size={14} className="shrink-0" aria-hidden="true" />
          <span>{t(`settings.chatPreview.${key}.title`)}</span>
        </button>
      ))}
    </div>
  );
}

function Reply({ bot, text, follow = false }: { bot: PreviewBot; text: string; follow?: boolean }) {
  const character = previewCharacter(bot);
  return (
    <div className={cn("flex items-start gap-2", follow && "preview-response")}>
      <PreviewPortrait id={bot} happy={follow} className="-ms-1 size-10" />
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="bot-identity font-semibold" data-bot-color={character.color}>{character.name}</span>
          <time className="text-[12px] text-ink-secondary tabular-nums">{formatTime(new Date(0).setHours(9, follow ? 50 : 49, 0, 0))}</time>
        </div>
        <p dir="auto">{text}</p>
      </div>
    </div>
  );
}

function Conversation({ bot, thread, simple, answered, toggle, children }: {
  bot: PreviewBot; thread: Thread; simple: boolean; answered: boolean; toggle: () => void; children?: ReactNode;
}) {
  const { state } = useStore();
  const { ctx } = useSettingsShell();
  const colored = useColorUserBubbles();
  const { model, brand } = EXAMPLES[bot];
  const character = previewCharacter(bot);
  const prompt = t(`settings.chatPreview.${thread}.prompt`);
  const title = t(`settings.chatPreview.${thread}.title`);
  const showAction = !ctx.client && showToolCallsEnabled(state.config, !simple);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (document.activeElement === button.current) button.current?.scrollIntoView({ block: "nearest" });
  }, [answered]);

  const sent = (text: string) => (
    <p dir="auto" className={cn("max-w-[var(--chat-bubble-pct)] self-end rounded-4xl bg-bubble-user px-3 py-2 text-[color:var(--color-bubble-user-ink)]", colored && "user-bubble-colored")}
      style={colored ? userBubbleStyle(character.color, { flat: simple }) : undefined}>
      <span className="sr-only">{t("chat.you")} </span>{text}
    </p>
  );

  return (
    <div className="flex min-w-0 flex-col gap-4 bg-app p-3 md:min-h-[404px] md:px-5 md:pb-5">
      <div className="flex flex-wrap items-center gap-2 border-b border-edge pb-2">
        <PreviewPortrait id={bot} happy={answered} className="-ms-2 size-12 md:size-16" />
        <div className="min-w-0 flex-1 basis-20">
          <div className="font-semibold">{character.name}</div>
          <div className="text-[12px] text-ink-secondary">{title}</div>
        </div>
        <div className="ms-auto flex items-center gap-2 text-[12px] text-ink-secondary" data-preview-model="">
          {ctx.team && !ctx.admin
            ? t("settings.chatPreview.managed")
            : <><SettingsBrandMark brand={brand} /><bdi>{model}</bdi></>}
        </div>
      </div>
      {children}
      <div key={thread} role="log" aria-label={`${character.name} · ${title}`} aria-live="polite" className="mx-auto flex w-full min-w-0 flex-1 flex-col gap-3 md:w-[var(--chat-card-pct)]">
        {sent(t(`settings.chatPreview.${thread}.question`))}
        {showAction && <div className="ps-12 text-[12px] text-ink-secondary">{t(`settings.chatPreview.${thread}.source`)}</div>}
        <Reply bot={bot} text={t(`settings.chatPreview.${thread}.answer`)} />
        {answered && <>
          {sent(prompt)}
          <Reply bot={bot} text={t(`settings.chatPreview.${thread}.reply`)} follow />
        </>}
      </div>
      <button ref={button} type="button" data-preview-reply="" onClick={toggle}
        className="ui-button max-w-full cursor-pointer self-end rounded-full touch:min-h-11">
        {answered ? t("settings.chatPreview.reset") : <>{prompt}<ArrowUp size={14} aria-hidden="true" /></>}
      </button>
    </div>
  );
}

function PreviewDialog({ initialMode, close }: { initialMode: InterfaceMode; close: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, close);
  const [mode, setMode] = useState(initialMode);
  const scroll = useRef<HTMLDivElement>(null);
  const [bot, setBot] = useState<PreviewBot>("iris");
  const [thread, setThread] = useState<Thread>("calendar");
  const [history, setHistory] = useState<Partial<Record<Thread, boolean>>>({});
  const narrow = useMediaQuery(PHONE_LAYOUT);
  const showThreads = useShowThreadsChoice();
  const grouped = useGroupByDepartment();
  const simple = mode === "simple";
  const panel = mode === "panel";
  const separate = panel && !narrow;
  const title = t("settings.chatPreview.title", { view: modeName(mode) });
  const label = t(!simple && (panel || grouped) ? "apps.category.design" : "sidebar.section.bots");
  const answered = !!history[thread];
  const chooseBot = (id: PreviewBot) => {
    if (id === bot) return;
    setBot(id);
    setThread(EXAMPLES[id].threads[0]);
  };
  const placement = panel ? (narrow ? "compact" : "column") : showThreads ? "inline" : "header";
  const threads = <ThreadList bot={bot} thread={thread} choose={setThread} placement={placement} />;

  return (
    <Layer modal>
      <div className="ui-scrim-light fixed inset-0 z-50 flex items-end justify-center pt-4 backdrop-blur-sm sm:items-center sm:p-4"
        onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
        <div ref={dialog} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} data-chat-preview={mode}
          className="ui-modal flex max-h-full w-full max-w-[830px] animate-pop-in flex-col overflow-hidden text-[13px] leading-5 [overflow-wrap:anywhere] text-ink motion-reduce:animate-none max-sm:rounded-b-none">
          <div className="flex shrink-0 items-center gap-3 border-b border-edge px-4 py-3 sm:px-5 sm:py-4">
            {!SIMPLE_ONLY && (
              <Select variant="ghost" data-preview-mode="" aria-label={interfaceModeTitle()} value={mode}
                onChange={(event) => {
                  setMode(event.currentTarget.value as InterfaceMode);
                  if (scroll.current) scroll.current.scrollTop = 0;
                }}>
                {(["simple", "advanced", "panel"] as const).map((value) => <option key={value} value={value}>{modeName(value)}</option>)}
              </Select>
            )}
            <div className="min-w-0 flex-1"><DialogTitle title={SIMPLE_ONLY ? title : t("settings.view.preview")} onClose={close} /></div>
          </div>
          <div ref={scroll} className="min-h-0 overflow-y-auto overscroll-contain p-3 sm:p-4">
            <div className={cn("grid overflow-hidden rounded-xl border border-edge bg-panel", separate
              ? "md:grid-cols-[19%_26%_minmax(0,1fr)]"
              : simple ? "md:grid-cols-[31%_minmax(0,1fr)]" : "md:grid-cols-[26%_minmax(0,1fr)]")}>
              <div role="group" aria-label={label} className={cn(
                "grid min-w-0 grid-cols-3 content-start gap-2 border-edge p-2 max-md:border-b md:border-e md:p-3",
                simple ? "md:grid-cols-2" : "md:grid-cols-1",
              )}>
                <div className="col-span-full px-2 py-1 text-[12px] font-medium text-ink-secondary max-md:hidden">{label}</div>
                {BOT_IDS.map((id) => (
                  <Fragment key={id}>
                    <button type="button" data-preview-bot={id} aria-pressed={id === bot} onClick={() => chooseBot(id)}
                      className={cn(selectable, "flex-col gap-1 px-1 py-2 aria-pressed:ring-1 aria-pressed:ring-accent/40 aria-pressed:ring-inset",
                        !simple && "md:flex-row md:gap-2 md:px-2 md:py-1")}>
                      <PreviewPortrait id={id} className={simple ? "aspect-square w-full max-w-20 md:max-w-28" : "size-14 md:size-12"} />
                      <span className="min-w-0">{previewCharacter(id).name}</span>
                    </button>
                    {id === bot && mode === "advanced" && showThreads && <div className="col-span-full max-md:order-last">{threads}</div>}
                  </Fragment>
                ))}
              </div>
              {panel && threads}
              <Conversation key={bot} bot={bot} thread={thread} simple={simple} answered={answered}
                toggle={() => setHistory((previous) => ({ ...previous, [thread]: !previous[thread] }))}>
                {mode === "advanced" && !showThreads && threads}
              </Conversation>
            </div>
            <p className="mt-3 text-[12px] leading-4 text-ink-secondary">{t(panel && narrow ? "settings.chatPreview.compact" : "settings.chatPreview.hint")}</p>
          </div>
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-edge px-5 py-3 pb-[max(12px,env(safe-area-inset-bottom))]">
            <span className="flex items-center gap-2 text-[12px] text-ink-secondary"><Eye size={14} aria-hidden="true" />{t("settings.chatPreview.sample")}</span>
            <button type="button" onClick={close} className="ui-button cursor-pointer rounded-full touch:min-h-11">{t("common.done")}</button>
          </div>
        </div>
      </div>
    </Layer>
  );
}

export function SettingsChatPreview() {
  const mode = useInterfaceMode();
  const view = modeName(mode);
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" data-settings-chat-preview="" aria-haspopup="dialog" className="ui-button max-w-full cursor-pointer rounded-full"
      onClick={() => setOpen(true)}>
      {t("settings.chatPreview.button", { view })}<ArrowUpRight size={14} aria-hidden="true" className="rtl:-scale-x-100" />
    </button>
    {open && <PreviewDialog initialMode={mode} close={() => setOpen(false)} />}
  </>;
}
