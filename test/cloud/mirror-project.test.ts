import { expect, test } from "bun:test";
import { Project, ADMIN_ROUTES } from "../../cloud/src/project.ts";
import type { DurableStorage, DurableSocket } from "../../cloud/src/store.ts";

const routes = new Set([
  ...ADMIN_ROUTES,
  ..."mcp commands command issue/create issue/update claim renew release holder memory decisions blocks/register head catalog invoke hold export provision restore restore/verify promote resume upgrade dump state approval import devices revoke portallist portalrevoke loginstart login invites invites/revoke members members/revoke feedback report test-v3 sync checkpoint rewrap status".split(
    " ",
  ),
]);

test("reserved object refuses every project route, sockets and alarms even after settings disappear", async () => {
  const storage = new Proxy({} as DurableStorage, {
    get() {
      throw new Error("storage opened");
    },
  });
  const id = { name: "~local", toString: () => "opaque" };
  const project = new Project({ id, storage });
  for (const route of routes)
    for (const method of ["GET", "POST"]) {
      for (const name of ["ordinary", "~local"]) {
        const response = await project.fetch(
          new Request(`https://example.org/p/${name}/${route}`, { method }),
        );
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("");
      }
    }
  await project.alarm();
  project.webSocketMessage({} as DurableSocket, "ping");
}, 5000);
