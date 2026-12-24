import type { WhiteboardElementInput, WhiteboardFillColor } from "../../../shared/whiteboard";
import { t } from "@/lib/i18n";
import { newElementId } from "./whiteboard-model";

export type WhiteboardTemplate = "flow" | "ideas" | "plan";

const heading = (y: number): WhiteboardElementInput => ({ type: "text", x: 0, y, w: 560, text: "", hint: t("whiteboard.template.title"), size: "l", weight: "bold" });

function flow(): WhiteboardElementInput[] {
  const [start, step, choice, yes, no] = Array.from({ length: 5 }, newElementId) as [string, string, string, string, string];
  return [
    heading(-140),
    { id: start, type: "shape", kind: "ellipse", x: 0, y: 0, w: 180, h: 100, text: "", hint: t("whiteboard.template.flow.start") },
    { id: step, type: "shape", kind: "rounded", x: 250, y: 0, w: 180, h: 100, text: "", hint: t("whiteboard.template.flow.step") },
    { id: choice, type: "shape", kind: "diamond", x: 500, y: -35, w: 220, h: 170, text: "", hint: t("whiteboard.template.flow.choice") },
    { id: yes, type: "shape", kind: "rounded", x: 820, y: 0, w: 180, h: 100, text: "", hint: t("whiteboard.template.flow.ifYes") },
    { id: no, type: "shape", kind: "rounded", x: 520, y: 230, w: 180, h: 100, text: "", hint: t("whiteboard.template.flow.ifNo") },
    { type: "arrow", from: { id: start }, to: { id: step } },
    { type: "arrow", from: { id: step }, to: { id: choice } },
    { type: "arrow", from: { id: choice, side: "right" }, to: { id: yes, side: "left" }, label: t("whiteboard.template.flow.yes") },
    { type: "arrow", from: { id: choice, side: "bottom" }, to: { id: no, side: "top" }, label: t("whiteboard.template.flow.no") },
  ];
}

function ideas(): WhiteboardElementInput[] {
  const colors: readonly WhiteboardFillColor[] = ["yellow", "blue", "green"];
  return [
    heading(-120),
    ...colors.flatMap((color, i): WhiteboardElementInput[] => {
      const x = i * 280;
      const note = (y: number): WhiteboardElementInput => ({ type: "sticky", x: x + 20, y, w: 200, h: 140, text: "", hint: t("whiteboard.template.ideas.note"), color });
      return [{ type: "frame", x, y: 0, w: 240, h: 340, title: t("whiteboard.template.ideas.theme", { number: i + 1 }) }, note(20), note(180)];
    }),
  ];
}

function plan(): WhiteboardElementInput[] {
  const columns = [t("whiteboard.template.plan.now"), t("whiteboard.template.plan.next"), t("whiteboard.template.plan.later")];
  const bar = (x: number, y: number, w: number, fill: WhiteboardFillColor): WhiteboardElementInput =>
    ({ type: "shape", kind: "rounded", x, y, w, h: 60, text: "", hint: t("whiteboard.template.plan.work"), fill });
  return [
    heading(-130),
    ...columns.map((text, i): WhiteboardElementInput => ({ type: "text", x: i * 300, y: 0, w: 260, text, weight: "bold" })),
    { type: "arrow", from: { x: 0, y: 46 }, to: { x: 900, y: 46 } },
    bar(0, 80, 320, "blue"),
    bar(240, 160, 340, "green"),
    bar(540, 240, 340, "yellow"),
    { type: "shape", kind: "diamond", x: 940, y: 195, w: 200, h: 150, text: "", hint: t("whiteboard.template.plan.goal"), fill: "peach" },
  ];
}

const TEMPLATES: Record<WhiteboardTemplate, () => WhiteboardElementInput[]> = { flow, ideas, plan };

/** The items a first page starts with. Their hints say what goes where and give way to what the person types. */
export function templateElements(template: WhiteboardTemplate): WhiteboardElementInput[] {
  return TEMPLATES[template]();
}
