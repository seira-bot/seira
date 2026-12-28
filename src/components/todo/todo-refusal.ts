import { serverErrorText } from "@/lib/server-error";
import { ApiError } from "@/state/api";

/** Why the server refused to add or change a todo, in the reader's language where the server names the reason. */
export function todoRefusal(error: unknown, fallback: string): string {
  return serverErrorText(error instanceof ApiError ? error.body : undefined, fallback);
}
