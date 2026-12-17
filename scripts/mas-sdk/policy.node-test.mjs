import assert from "node:assert/strict";
import { test } from "node:test";
import { freeModels, modelFetch, storePolicy } from "./policy.mjs";

const free = { input: 0, output: 0, cache: { read: 0, write: 0 } };
const model = {
  type: "chat", enabled: true, status: "active", providerID: "opencode", name: "Test", id: "test-free",
  modelID: "test-free", cost: [free], settings: { apiKey: "unused" },
};

test("only active free chat models from OpenCode can appear in the Store catalog", () => {
  const invalid = [
    { enabled: false }, { status: "deprecated" }, { type: "image" }, { providerID: "other" },
    { id: "paid", modelID: "paid" }, { id: "../test-free", modelID: "../test-free" },
    { id: "nemotron-free", modelID: "nemotron-free" }, { modelID: "paid" },
    { cost: undefined }, { cost: [] }, { cost: [free, { ...free, output: 1 }] },
    { cost: [{ ...free, cache: { read: 0, write: 1 } }] }, { cost: [{ ...free, input: 1 }] },
  ];
  assert.deepEqual(freeModels([model, ...invalid.map(overrides => ({ ...model, ...overrides }))]),
    [{ id: "opencode/test-free", name: "Test" }]);
});

test("the Store SDK disables tools, plugins and integrations", () => {
  assert.deepEqual(storePolicy.plugins, []);
  assert.deepEqual(storePolicy.permissions, [{ action: "*", resource: "*", effect: "deny" }]);
  for (const action of ["tool.use", "mcp.use", "skill.use", "websearch.use", "integration.connect"]) {
    assert(storePolicy.policies.some(policy => policy.action === action && policy.resource === "*" && policy.effect === "deny"));
  }
  assert.equal(storePolicy.update, "disable");
  assert.equal(storePolicy.share, "disabled");
});

test("the SDK can only send inference requests during an approved turn", async () => {
  const endpoint = "https://opencode.ai/inference/openai/v1/chat/completions";
  const calls = [];
  let active = false;
  const send = modelFetch(() => active, async (req, options) => calls.push([req.url, options.redirect]));
  const post = { method: "POST" };
  await assert.rejects(send(endpoint, post), /Blocked/);
  active = true;
  await assert.rejects(send(endpoint), /Blocked/);
  await assert.rejects(send("https://opencode.ai/models", post), /Blocked/);
  await assert.rejects(send("https://opencode.ai.example.org/inference/x", post), /Blocked/);
  await assert.rejects(send("http://opencode.ai/inference/x", post), /Blocked/);
  await send(new Request(endpoint, post));
  assert.deepEqual(calls, [[endpoint, "error"]]);
});
