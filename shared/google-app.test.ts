import { describe, expect, it } from "vitest";

import { CURATED_CONNECTOR_SLUGS } from "./connector-curated.ts";
import {
  GOOGLE_APP_MCP_SERVER, GOOGLE_APP_SLUG, GOOGLE_APP_TOOL_PREFIX, GOOGLE_IDENTITY_SCOPES, GOOGLE_SERVICES, type GoogleService,
} from "./google-app.ts";

const services: [string, GoogleService][] = Object.entries(GOOGLE_SERVICES);

describe("the built-in Google connection contract", () => {
  it("has names no Composio app uses", () => {
    expect(CURATED_CONNECTOR_SLUGS).not.toContain(GOOGLE_APP_SLUG);
    expect(CURATED_CONNECTOR_SLUGS).not.toContain(GOOGLE_APP_MCP_SERVER);
    expect(GOOGLE_APP_TOOL_PREFIX).toBe(`${GOOGLE_APP_SLUG.toUpperCase()}_`);
  });

  // Every scope here is one Google must approve, so adding or widening one is a deliberate change to this list.
  it("asks for these scopes and no others", () => {
    expect([...GOOGLE_IDENTITY_SCOPES]).toEqual(["openid", "email"]);
    const asked = new Set(services.flatMap(([, service]) => service.scopes));
    expect([...asked].map((url) => url.replace("https://www.googleapis.com/auth/", "")).sort()).toEqual([
      "calendar.calendarlist.readonly", "calendar.events", "calendar.freebusy", "contacts.readonly", "drive.file", "meetings.space.created",
    ]);
  });

  it("holds back the services whose scope class is not confirmed", () => {
    expect(services.filter(([, service]) => service.held).map(([id]) => id)).toEqual(["calendar", "contacts"]);
  });
});
