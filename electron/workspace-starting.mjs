import { createRequire } from "node:module";

const { LOCAL_ID } = createRequire(import.meta.url)("./environments.cjs");

/**
 * The page of this computer's server says which local workspace is starting while the switch replaces that server.
 *
 * @param {{ send(place: { name: string | null } | null): void }} deps `send`: to the window's page, null once it is over.
 */
export function createWorkspaceStarting({ send }) {
  let turn = 0;
  return {
    /** Answers what ends the message. A newer switch's message is not ended by an older one. */
    show(place) {
      const mine = ++turn;
      // This computer has no name of its own: the page says it in its language.
      send({ name: !place || place.id === LOCAL_ID ? null : place.name });
      return () => { if (mine === turn) send(null); };
    },
  };
}
