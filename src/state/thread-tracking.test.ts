import { expect, it } from "vitest";

import { initialState, reducer, type AppState, type Bot, type Group } from "./store";

const task = (extra: object = {}) => ({ threadId: "t1", title: "Launch", createdAt: 1, ...extra });

it("takes the mark from each frame of another client's change, also when the mark goes away", () => {
  const start = {
    ...initialState,
    bots: [{ id: "nova", threadId: "t1", name: "Nova", messages: [], tasks: [task(), task({ threadId: "t2" })] } as unknown as Bot],
    groups: [{ id: "desk", threadId: "t1", name: "Desk", memberIds: [], messages: [], tasks: [task()] } as unknown as Group],
  } as AppState;
  const frame = (state: AppState, extra: object) => {
    const bots = reducer(state, { type: "botPatched", bot: { id: "nova", threadId: "t1", tasks: [task(extra)] } as never, tasksPartial: true });
    return reducer(bots, { type: "groupPatched", group: { id: "desk", threadId: "t1", tasks: [task(extra)] } as never });
  };
  const marks = (state: AppState) => [state.bots[0]!.tasks!.map((one) => one.tracked), state.groups[0]!.tasks!.map((one) => one.tracked)];
  const tracked = frame(start, { tracked: true });
  expect(marks(tracked)).toEqual([[true, undefined], [true]]);
  expect(marks(frame(tracked, {}))).toEqual([[undefined, undefined], [undefined]]);
});
