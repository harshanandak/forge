import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHARE_EFFECT } from "../../../src/assembly/artifact-store-service.ts";
import {
  approvedSince,
  offerSource,
} from "../../../src/assembly/artifact-transfer/approval.ts";
import {
  setGrant,
  sharingGrant,
  sharingProject,
} from "../../fixtures/sharing-project.ts";

const { signal } = new AbortController();
const owner = { namespace: "example.org/one", project: randomUUID() };
let base: string;
let device: string;
let one: ReturnType<typeof sharingProject>;

beforeEach(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "approval-")));
  device = join(base, "device");
  one = sharingProject(join(base, "one"), owner);
  await setGrant(device, one.digest(), sharingGrant);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
const since = (from = one.running, of = owner, pageSize?: number) =>
  approvedSince(device, SHARE_EFFECT, of, offerSource(from), signal, pageSize);

test("an approval counts from the grant that began it, however often it is confirmed or widened", async () => {
  expect(await since()).toBe(1);
  await setGrant(device, one.digest(), sharingGrant);
  await setGrant(device, one.digest(), {
    admitted: true,
    effects: [SHARE_EFFECT, "files:read"],
  });
  expect(await since()).toBe(1);
}, 20_000);

test("an approval confirmed over several history pages still counts from the grant that began it", async () => {
  await setGrant(device, one.digest(), sharingGrant, 4);
  expect(await since(one.running, owner, 2)).toBe(1);
  await setGrant(device, one.digest());
  await setGrant(device, one.digest(), sharingGrant, 4);
  expect(await since(one.running, owner, 2)).toBe(7);
}, 20_000);

test("a grant that was taken back and given again is a new approval", async () => {
  const taken = [{ admitted: true, effects: [] }, undefined];
  for (const [index, record] of taken.entries()) {
    await setGrant(device, one.digest(), record);
    expect(await since()).toBeUndefined();
    await setGrant(device, one.digest(), sharingGrant);
    expect(await since()).toBe(3 + 2 * index);
  }
  await setGrant(device, one.digest(), { ...sharingGrant, admitted: false });
  expect(await since()).toBeUndefined();
}, 20_000);

test("a removed, disabled or changed block and another project's id have no approval", async () => {
  one.configure({});
  expect(await since()).toBeUndefined();
  one.configure({ one: { ...one.block, enabled: false } });
  expect(await since()).toBeUndefined();
  one.configure({ one: one.block });
  one.change("2.0.0");
  expect(await since()).toBeUndefined();
  one.change("1.0.0");
  expect(await since()).toBe(1);
  one.identify(randomUUID());
  expect(await since()).toBeUndefined();
  one.identify(owner.project);
  const other = { ...owner, namespace: "example.org/two" };
  expect(await since(one.running, other)).toBeUndefined();
}, 20_000);

test("two clones keep their own approvals, and a moved or deleted folder has none", async () => {
  const two = sharingProject(join(base, "two"), owner);
  two.change("2.0.0");
  const running = {
    root: two.root,
    block: { digest: two.digest(), shipped: false },
  };
  expect(await since(running)).toBeUndefined();
  await setGrant(device, two.digest(), sharingGrant);
  one.configure({});
  expect(await since()).toBeUndefined();
  expect(await since(running)).toBe(1);
  renameSync(two.root, join(base, "moved"));
  expect(await since(running)).toBeUndefined();
  one.configure({ one: one.block });
  one.remove();
  expect(await since()).toBeUndefined();
}, 20_000);

test("an approval that cannot be read is an error, never a yes", async () => {
  writeFileSync(join(one.root, ".forge/project.json"), "{");
  await expect(since()).rejects.toThrow("not valid JSON");
  one.identify(owner.project);
  rmSync(device, { recursive: true });
  const read = await since().catch(() => undefined);
  expect(read).toBeUndefined();
}, 20_000);

test("a block that ships with Forge needs no grant, only its place in the config", async () => {
  const shipped = { digest: one.digest(), shipped: true };
  const running = { root: one.root, block: shipped };
  const memory = { ...owner, namespace: "forge/memory" };
  expect(await since(running, memory)).toBeUndefined();
  one.configure({ memory: {} });
  expect(await since(running, memory)).toBe(0);
  expect(await since(running)).toBeUndefined();
}, 20_000);
