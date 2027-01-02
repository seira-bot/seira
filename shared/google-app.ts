// The built-in Google connection: fixed names, services and the OAuth scopes each may ask for.
// Kept apart from the Composio apps (gmail, googlecalendar, googledrive, ...), which this does not replace.

/** The connector slug in a bot's connectorScopes.apps and connectorTools. */
export const GOOGLE_APP_SLUG = "google_app";
/** The MCP server name bots see (tools arrive as mcp__google_app__GOOGLE_APP_<ACTION>). */
export const GOOGLE_APP_MCP_SERVER = "google_app";
export const GOOGLE_APP_TOOL_PREFIX = "GOOGLE_APP_";

/** Asked at every sign-in, to tell one Google account from another. */
export const GOOGLE_IDENTITY_SCOPES = ["openid", "email"] as const;

/** Not configurable: whoever can repoint these receives the sign-in codes and tokens. Tests inject a fetch instead. */
export const GOOGLE_OAUTH = Object.freeze({
  issuer: "https://accounts.google.com",
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
  revocationEndpoint: "https://oauth2.googleapis.com/revoke",
} as const);

const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;

export interface GoogleService {
  name: string;
  scopes: readonly string[];
  /** Must not be offered: how Google classifies these scopes is not confirmed, so the verification they need is unknown. */
  held?: true;
}

/** Sheets and Docs ask for drive.file only, so they reach just the files Seira made or the person picked. */
export const GOOGLE_SERVICES = {
  calendar: { name: "Calendar", scopes: [scope("calendar.events"), scope("calendar.calendarlist.readonly"), scope("calendar.freebusy")], held: true },
  meet: { name: "Meet", scopes: [scope("meetings.space.created")] },
  drive: { name: "Drive", scopes: [scope("drive.file")] },
  sheets: { name: "Sheets", scopes: [scope("drive.file")] },
  docs: { name: "Docs", scopes: [scope("drive.file")] },
  contacts: { name: "Contacts", scopes: [scope("contacts.readonly")], held: true },
} as const satisfies Record<string, GoogleService>;

export type GoogleServiceId = keyof typeof GOOGLE_SERVICES;
