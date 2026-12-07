/** Names of another publisher's images, paths and labels. Only Seira's own names pass the connector's checks. */
export const FOREIGN = {
  server: "ghcr.io/another-owner/another-app",
  home: "ghcr.io/another-owner/another-app-cloud-home",
  connector: "ghcr.io/another-owner/another-connector",
  environmentPath: "/.well-known/another-app/environment",
  app: "another-app",
  label: (name: string) => `com.another-app.${name}`,
  channel: "another-box.v2",
} as const;
