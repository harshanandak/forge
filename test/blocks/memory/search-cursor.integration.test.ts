import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { done, openHarness, type Harness } from "./lib.ts";

setDefaultTimeout(60_000);

const open: Harness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0).reverse()) await harness.close();
});

interface Page {
  hits: { id: string }[];
  next?: string;
}
const agent = { caller: "agent" } as const;
const DEVICE_NOTES = 5;
const REFUSAL =
  "This cursor belongs to a search over other levels or projects; repeat that search's level and projects";

async function project(name: string, deviceRoot?: string): Promise<Harness> {
  const harness = await openHarness(
    ["memory"],
    {},
    { project: name, ...(deviceRoot === undefined ? {} : { deviceRoot }) },
  );
  open.push(harness);
  return harness;
}
const add = async (h: Harness, text: string, level: "device" | "project") =>
  (done(await h.call("memory.add", { text, level }, agent)) as { id: string })
    .id;
const call = (h: Harness, input: object = {}) =>
  h.call("memory.search", { query: "heron", limit: 2, ...input }, agent);
const search = async (h: Harness, input: object = {}) =>
  done(await call(h, input)) as Page;
const ids = (page: Page) => page.hits.map((hit) => hit.id);

async function refused(h: Harness, input: object) {
  const result = await call(h, input);
  expect(result.ok ? "accepted" : result.error).toMatchObject({
    code: "INPUT_INVALID",
    message: REFUSAL,
  });
}
async function emptyProject() {
  const h = await project("alpha");
  const device: string[] = [];
  for (let index = 0; index < DEVICE_NOTES; index += 1)
    device.push(await add(h, `heron sighting ${index}`, "device"));
  const first = await search(h);
  expect(first.next).toBeDefined();
  return { h, device, first };
}
const oldCursor = (prefixes: readonly string[], position: string) =>
  `${createHash("sha256")
    .update(JSON.stringify([null, ...prefixes]))
    .digest("hex")
    .slice(0, 16)}:${position}`;

test("integration: a project empty at page one stays empty on every later page", async () => {
  const { h, first } = await emptyProject();
  const note = await add(h, "heron nest in the project", "project");
  const second = await search(h, { cursor: first.next });
  await add(h, "heron nest number two", "project");
  const third = await search(h, { cursor: second.next });
  for (const page of [second, third]) {
    expect(page.hits.length).toBeGreaterThan(0);
    expect(ids(page).every((id) => id.startsWith("device/"))).toBe(true);
  }
  const named = await search(h, {
    cursor: first.next,
    projects: [note.split("/")[1]!],
  });
  expect(ids(named)).toEqual(ids(second));
});

test("integration: a walk continues past the first project note and repeats or drops nothing", async () => {
  const { h, device, first } = await emptyProject();
  await add(h, "heron nest in the project", "project");
  const seen = ids(first);
  for (let cursor = first.next; cursor !== undefined;) {
    const page = await search(h, { cursor });
    seen.push(...ids(page));
    cursor = page.next;
  }
  expect(seen).toHaveLength(DEVICE_NOTES);
  expect([...seen].sort()).toEqual([...device].sort());
});

test("integration: a fresh search after the walk finds the first project note", async () => {
  const { h, first } = await emptyProject();
  const note = await add(h, "heron nest in the project", "project");
  await search(h, { cursor: first.next });
  expect(ids(await search(h, { limit: 50 }))).toContain(note);
});

test("integration: an older cursor works for a project with notes and is refused for one that was empty", async () => {
  const { h, device } = await emptyProject();
  const old = oldCursor(["device"], `${DEVICE_NOTES + 1}:2`);
  await refused(h, { cursor: old });
  const note = await add(h, "heron nest in the project", "project");
  await refused(h, { cursor: old });
  const prefix = note.slice(0, note.lastIndexOf("/"));
  const whole = ids(await search(h, { limit: 50 }));
  const page = await search(h, {
    cursor: oldCursor(["device", prefix], `${DEVICE_NOTES + 1}.2:2`),
    limit: 50,
  });
  expect(ids(page)).toEqual(whole.slice(2));
  expect(whole).toHaveLength(device.length + 1);
});

test("integration: an empty project's cursor is refused when altered or used for other levels or another project", async () => {
  const { h, first } = await emptyProject();
  const other = await project("beta", h.deviceRoot);
  const cursor = first.next!;
  const altered = `${cursor.startsWith("0") ? "1" : "0"}${cursor.slice(1)}`;
  const extraBound = cursor.replace(/:(\d+):/, ":$1.x:");
  const wrong = async () => {
    await refused(h, { cursor: altered });
    await refused(h, { cursor: extraBound });
    await refused(h, { cursor, level: "device" });
    await refused(other, { cursor });
  };
  await wrong();
  await add(h, "heron nest in alpha", "project");
  await add(other, "heron nest in beta", "project");
  await wrong();
});
