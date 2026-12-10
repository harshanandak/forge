import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import { createWorker } from "../../cloud/src/worker.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(5_000);

function fixture(selector: string) {
  const seen: string[] = [];
  const env = {
    ADMIN_TOKEN: "fixture-admin",
    FORGE_CLOUD_PROJECT: "alpha",
    FORGE_V3_PROJECTS: selector,
    PROJECTS: {
      idFromName: (name: string) => {
        seen.push(name);
        return name;
      },
      get: (id: unknown) => ({
        fetch: () =>
          Promise.resolve(Response.json({ ok: true, value: { project: id } })),
      }),
    },
  } as never;
  const worker = createWorker(undefined, undefined, true);
  const status = (project: string) =>
    worker.fetch(
      new Request(`https://w.example/p/${project}/status`, {
        headers: { authorization: "Bearer fixture-admin" },
      }),
      env,
    );
  return { seen, status };
}

test("a two-project selector admits the second project to its own object and refuses an unlisted project with no object lookup", async () => {
  const { seen, status } = fixture("alpha,beta");
  const beta = await status("beta");
  expect(beta.status).toBe(200);
  expect(await beta.json()).toMatchObject({ value: { project: "beta" } });
  expect(seen).toEqual(["beta"]);
  const gamma = await status("gamma");
  expect(gamma.status).toBe(403);
  expect(await gamma.json()).toMatchObject({
    ok: false,
    error: { code: "AUTH_FORBIDDEN" },
  });
  expect(seen).toEqual(["beta"]);
});

test("a malformed selector admits no project and never falls back to FORGE_CLOUD_PROJECT", async () => {
  const { seen, status } = fixture("alpha,ALPHA");
  const alpha = await status("alpha");
  expect(alpha.status).toBe(403);
  expect(seen).toEqual([]);
});
