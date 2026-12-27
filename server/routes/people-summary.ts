// GET /api/people/summary: who can sign in here, to read only, for an admin's phone. Every field is named one by one, so
// a new field of a session, the plan or the sign-in lists never reaches a phone by itself.
import type { PeopleSummary } from "../../packages/phone-protocol/src/responses.ts";
import { listedPeople, placeListsPeople, signedInPeople, type PersonSession, type SignInPerson } from "../../shared/people-list.ts";
import type { PeoplePlanStatus } from "../../shared/people-plan.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface PeopleSummaryRouteDeps {
  /** Which kind of place this server is. A Team Cloud is a Cloud too. */
  place(): { desktop: boolean; sharing: boolean; cloud: "personal" | "team" | null };
  /** The organization's Admin decides who comes in. */
  portal(): boolean;
  /** The sign-in lists as Settings → People reads them. */
  lists(): { admins: readonly string[]; members: readonly string[] };
  sessions(): readonly PersonSession[];
  plan(): PeoplePlanStatus;
}

const shown = (person: SignInPerson): PeopleSummary["people"][number] => ({
  entry: person.entry,
  role: person.role,
  lastSeenAt: person.lastSeenAt,
  devices: person.devices,
  ...(person.via ? { via: person.via } : {}),
});

export function peopleSummary(deps: PeopleSummaryRouteDeps): PeopleSummary {
  const { desktop, sharing, cloud } = deps.place();
  if (!placeListsPeople({ here: desktop, sharing, cloud: cloud !== null })) {
    return { state: cloud === "team" ? "teamCloud" : cloud === "personal" ? "myCloud" : "notShared", people: [] };
  }
  if (deps.portal()) return { state: "managedElsewhere", people: signedInPeople(deps.sessions()).map(shown) };
  const plan = deps.plan();
  return {
    state: "listed",
    people: listedPeople(deps.lists(), deps.sessions(), plan.applies ? plan.joined : []).map(shown),
    ...(plan.applies ? { places: { used: plan.people, limit: plan.plan === "free" ? plan.limit : null } } : {}),
  };
}

export function createPeopleSummaryRoutes(deps: PeopleSummaryRouteDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (path !== "/api/people/summary" || method !== "GET") return PASS;
    return json(res, 200, peopleSummary(deps));
  };
}
