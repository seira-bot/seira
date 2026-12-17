import { parentPort, workerData } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import manifest from "./package.json" with { type: "json" };
import { freeModels, modelFetch, storePolicy } from "./policy.mjs";

const version = manifest.dependencies["@opencode/sdk"];

async function run({ mode, home, model, prompt }) {
  let sending = false;
  const request = modelFetch(() => sending, globalThis.fetch);
  globalThis.fetch = request;
  const { OpenCode } = await import("@opencode/sdk");
  const client = await OpenCode.create({
    database: { path: ":memory:" }, models: { fetch: false }, fs: { filewatcher: false, fff: false },
    config: { directory: home, project: false, claude: false, content: JSON.stringify(storePolicy) },
    instructions: { claude: false }, fetch: request,
  });
  try {
    // The SDK registers its built-in providers asynchronously.
    const end = Date.now() + 40_000;
    let models = [];
    do {
      const result = await client.model.list({ location: { directory: home }, types: ["chat"] });
      models = freeModels(result.data);
      if (models.length) break;
      await delay(200);
    } while (Date.now() < end);
    if (mode === "check") return { version, models };
    if (mode !== "chat" || !models.some(option => option.id === model)) return { error: "model" };
    sending = true;
    const result = await client.experimental.generate.text({
      model: { providerID: "opencode", id: model.slice("opencode/".length) }, prompt,
    });
    return { model, text: result.text };
  } finally {
    sending = false;
    await client.close();
  }
}

try {
  parentPort.postMessage(await run(workerData));
} catch (error) {
  const limited = /free[-_ ](?:usage[-_ ])?limit|rate[-_ ]limit|too many requests|\b429\b/i.test(
    [error?.status, error?.reason, error?.message, error?.cause?.message].join(" "));
  parentPort.postMessage({ error: limited ? "limit" : "unavailable" });
}
