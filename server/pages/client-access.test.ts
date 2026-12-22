import { beforeEach, describe, expect, it, vi } from "vitest";

import { readEstateAccess } from "../../shared/estate-access.ts";
import { FAKE_DESKTOP_TOKEN, FAKE_TOKEN_URL, fakePagesService } from "../testing/fake-pages.ts";
import { createPagesClient } from "./client.ts";

const files = [{ path: "index.html", data: Buffer.from("<h1>Bake sale</h1>") }];

describe("who can open a published page", () => {
  const beforeUpload = vi.fn();
  /** Every answer's body passes through `change` on its way back. */
  const setup = (access?: readonly string[], change: (body: Record<string, unknown>, method: string) => Record<string, unknown> = (body) => body) => {
    const service = fakePagesService(access ? { access } : {});
    const sent: string[] = [];
    const client = createPagesClient({ access: () => ({ kind: "desktop", url: FAKE_TOKEN_URL, token: FAKE_DESKTOP_TOKEN }), fetch: async (input, init) => {
      sent.push(init!.method!);
      const response = await service.fetch(input, init);
      return Response.json(change(await response.json() as Record<string, unknown>, init!.method!), { status: response.status });
    } });
    return { service, sent, client };
  };
  beforeEach(() => beforeUpload.mockClear());

  it("reads an answer without an access value as anyone with the link, and asks for none by itself", async () => {
    const { service, client } = setup();
    expect(await client.publish({ title: "Bake sale", files, beforeUpload })).toMatchObject({ ok: true, access: "link" });
    expect(service.minted).toEqual([{ action: "create", caller: "desktop" }]);
  });

  it.each([["invited", "only invited people"], ["team", "only your team"]] as const)("sends nothing when the service doesn't know %s", async (access, words) => {
    // One service ignores the field, the other says no.
    for (const supported of [undefined, ["link"]]) {
      const { service, sent, client } = setup(supported);
      expect(await client.publish({ title: "Bake sale", files, access, beforeUpload })).toEqual({ ok: false, reason: "refused",
        message: `Sharing a page with ${words} isn't available on this account yet, so nothing was published. A published page can be opened by anyone with the link.` });
      expect(service.minted).toEqual([{ action: "create", access, caller: "desktop" }]);
      expect(sent).toEqual(["POST"]);
      expect(service.pages.size).toBe(0);
    }
    expect(beforeUpload).not.toHaveBeenCalled();
  });

  it("leaves a public page as it is when it can't be narrowed", async () => {
    const { service, client } = setup();
    const made = await client.publish({ title: "Bake sale", files, beforeUpload });
    const pageId = made.ok ? made.pageId : "";
    expect(await client.publish({ title: "Changed", files, pageId, access: "invited", beforeUpload })).toMatchObject({ ok: false, reason: "refused" });
    expect(service.pages.get(pageId)?.title).toBe("Bake sale");
  });

  it("publishes with an access the service confirms, and an update that names none keeps it", async () => {
    const { service, client } = setup(["invited", "team", "link"]);
    const made = await client.publish({ title: "Bake sale", files, access: "invited", beforeUpload });
    expect(made).toMatchObject({ ok: true, access: "invited" });
    const pageId = made.ok ? made.pageId : "";
    expect(await client.publish({ title: "Bake sale", files, pageId, beforeUpload })).toMatchObject({ ok: true, access: "invited" });
    expect(service.pages.get(pageId)?.access).toBe("invited");
    expect(await client.unpublish(pageId)).toMatchObject({ ok: true });
  });

  it.each(["everyone", "", null, ["link"]])("sends nothing after an access it doesn't know: %j", async (access) => {
    const { sent, client } = setup(["link"], (body) => ({ ...body, access }));
    for (const wanted of [{}, { access: "link" as const }, { access: "team" as const }]) {
      expect(await client.publish({ title: "Bake sale", files, ...wanted, beforeUpload })).toMatchObject({ ok: false, reason: "refused" });
    }
    expect(sent).toEqual(["POST", "POST", "POST"]);
    expect(readEstateAccess(access)).toBeNull();
  });

  it("keeps a page removable when it was stored with another access than the one confirmed", async () => {
    const { service, client } = setup(["invited", "link"], ({ access, ...body }, method) => method === "PUT" ? body : { ...body, access });
    const outcome = await client.publish({ title: "Bake sale", files, access: "invited", beforeUpload });
    const [pageId] = [...service.pages.keys()];
    expect(outcome).toMatchObject({ ok: false, message: "The page was uploaded, but who can open it couldn't be confirmed. Unpublish it to remove it.", uncertain: { pageId } });
    expect(beforeUpload).toHaveBeenCalledTimes(1);
  });
});
