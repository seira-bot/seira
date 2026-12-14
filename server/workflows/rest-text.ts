export const WORKFLOW_TIME_WAIT = "Waiting for the planned time";
export const WORKFLOW_DELIVERY_WAIT = "Waiting for the chat to receive the message";

const BOT_WAIT_START = "Waiting for ";
const BOT_WAIT_END = " to finish other work";

export const workflowBotWait = (name: string): string => `${BOT_WAIT_START}${name}${BOT_WAIT_END}`;

/** The workflow waits without help from a person. */
export function isWorkflowRest(attention: string | undefined): boolean {
  return attention === WORKFLOW_TIME_WAIT || attention === WORKFLOW_DELIVERY_WAIT || (attention !== undefined && attention.startsWith(BOT_WAIT_START) && attention.endsWith(BOT_WAIT_END));
}
