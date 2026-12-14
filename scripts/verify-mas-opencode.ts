import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { OPENCODE_STANDALONE as release } from "../server/drivers/acp/opencode-release.ts";
import { launchVerificationServer } from "./control-seira.ts";
import { fixtureApi } from "./testing/preview-fixture.ts";

assert(process.argv[2], "Specify the path of the official OpenCode executable.");
const command = resolve(process.argv[2]);
const asset = Object.entries(release.assets).find(([target]) => target === process.platform + "-" + process.arch)?.[1];
assert(asset?.executableSha256);
const hash = createHash("sha256");
for await (const chunk of createReadStream(command)) hash.update(chunk);
assert.equal(hash.digest("hex"), asset.executableSha256);
const fixture = await launchVerificationServer({ SEIRA_MAC_APP_STORE: "1", SEIRA_MAS_OPENCODE_PATH: command });
try {
  const { url } = fixture.info;
  const api = fixtureApi(url, { headers: { origin: url } });
  const address = "https://opencode.ai";
  const consent = "/api/instances/opencodeGo/model-consent";
  const inspect = async (authorized: boolean) => {
    const config = await api("GET", "/api/config");
    assert.equal(config.macAppStore, true);
    assert.equal(config.modelConsent?.opencodeGo, authorized ? address : undefined);
    const { instances } = await api("GET", "/api/instances?fresh=1");
    const instance = instances.find((entry: { instanceId: string }) => entry.instanceId === "opencodeGo");
    assert.equal(instance?.consentUrl, address);
    assert.equal(instance.snapshot.state, authorized ? "available" : "unavailable");
    const ids: string[] = instance.models.options.map(({ id }: { id: string }) => id);
    if (!authorized) return assert.deepEqual(ids, []);
    assert(ids.includes(instance.models.default));
    for (const id of ids) {
      assert.match(id, /^opencode\/[\w.-]+-free$/);
      assert.doesNotMatch(id, /^opencode\/nemotron/i);
    }
    console.log("OpenCode", release.version, "free models", ids);
  };
  await inspect(false);
  await api("POST", consent, { url: address });
  await inspect(true);
  await api("POST", consent, { url: null });
  await inspect(false);
  console.log("Consent, model discovery and revocation passed. No chat message was sent.");
} finally {
  await fixture.close();
}
