export const storePolicy = {
  permissions: [{ action: "*", resource: "*", effect: "deny" }],
  policies: [
    ...["tool.use", "mcp.use", "skill.use", "websearch.use", "integration.connect", "experimental.server.pair",
      "provider.use", "integration.use"].map(action => ({ action, resource: "*", effect: "deny" })),
    ...["provider.use", "integration.use"].map(action => ({ action, resource: "opencode", effect: "allow" })),
  ],
  update: "disable", share: "disabled", automations: false, snapshots: false, lsp: false, mcp: { servers: {} }, plugins: [],
};

export function freeModels(models) {
  return models.filter(m => m.type === "chat" && m.enabled === true && m.status === "active"
    && m.providerID === "opencode" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*-free$/.test(m.id)
    && !/^nemotron/i.test(m.id) && m.modelID === m.id
    && Array.isArray(m.cost) && m.cost.length > 0 && m.cost.every(tier =>
      tier.input === 0 && tier.output === 0 && tier.cache?.read === 0 && tier.cache?.write === 0))
    .map(({ id, name }) => ({ id: "opencode/" + id, name }));
}

export function modelFetch(allowed, request) {
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (!allowed() || req.method !== "POST" || url.origin !== "https://opencode.ai"
      || !url.pathname.startsWith("/inference/")) throw new Error("Blocked OpenCode request");
    return request(req, { redirect: "error" });
  };
}
