import { useEffect, useState } from "react";

import { useStore } from "@/state/store";
import { useTeamPeople } from "@/state/team-people";
import { forgetRefused, lacksAdminScope } from "./admin-scope";
import { confirmOwnerOrAdmin } from "./use-owner-or-admin";

/** True while the server refuses this session the list of AI providers. Asks again each time the page that calls it opens.
 * A team's member is shown nothing: what isn't theirs to change is left out. */
export function useProvidersRefused(): boolean {
  const { refreshInstances } = useStore();
  const team = useTeamPeople() !== null;
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    forgetRefused("/api/instances");
    let current = true;
    refreshInstances({ cached: true, reportErrors: true }).then(
      () => { confirmOwnerOrAdmin(); if (current) setRefused(false); },
      (error) => { if (current) setRefused(lacksAdminScope(error)); },
    );
    return () => { current = false; };
  }, [refreshInstances]);
  return refused && !team;
}
