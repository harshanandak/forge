import { expect, setDefaultTimeout, test } from "bun:test";
import {
  formatIssueOrientPack,
  orientItemFromShow,
  orientLinksFromRecords,
  type OrientItem,
} from "../../src/assembly/issue-orient.ts";
import {
  buildContextIndex,
  buildOrientPacket,
  formatOrientPacket,
} from "../../src/blocks/work/context-docs/index.ts";

setDefaultTimeout(30_000);

const guideText =
  "---\nid: guide-a\nkind: doc\ntitle: Guide A\nstatus: active\nlinks: [forge-1]\nupdated: 2026-12-11\n---\nBody of guide-a.\n";

const packet = buildOrientPacket(
  buildContextIndex([{ path: "guide.md", text: guideText }]),
  "forge-1",
);

const fullItem: OrientItem = {
  id: "forge-1",
  title: "Orient the pack",
  status: "open",
  kind: "task",
  labels: ["p1", "area:work"],
  dependsOn: ["forge-2"],
  claim: {
    owner: "builder",
    sessionId: "session-1",
    expiresAt: "2026-12-12T01:00:00.000Z",
  },
};

test("formatIssueOrientPack renders every section and the orient packet verbatim", () => {
  const pack = formatIssueOrientPack(
    fullItem,
    [{ relation: "delivers", url: "https://example.test/pr/1" }],
    packet,
  );
  expect(pack).toBe(
    [
      "# forge-1: Orient the pack",
      "",
      "- Status: open",
      "- Kind: task",
      "- Labels: p1, area:work",
      "- Depends on: forge-2",
      "- Links:",
      "  - delivers: https://example.test/pr/1",
      "- Claim: builder (session-1), expires 2026-12-12T01:00:00.000Z",
      "",
      formatOrientPacket(packet),
    ].join("\n"),
  );
});

test("formatIssueOrientPack omits kind, links, claim and docs sections when absent", () => {
  const item: OrientItem = {
    id: "forge-9",
    title: "Bare issue",
    status: "closed",
    labels: [],
    dependsOn: [],
  };
  const emptyPacket = buildOrientPacket(buildContextIndex([]), "forge-9");
  const pack = formatIssueOrientPack(item, [], emptyPacket);
  expect(pack).toBe(
    "# forge-9: Bare issue\n\n- Status: closed\n- Labels: none\n- Depends on: none\n",
  );
  expect(pack).not.toContain("Kind:");
  expect(pack).not.toContain("Links:");
  expect(pack).not.toContain("Claim:");
  expect(pack).not.toContain("Orient packet for");
  expect(pack).not.toContain("No linked context docs");
});

test("formatIssueOrientPack strips line breaks from single-line fields", () => {
  const pack = formatIssueOrientPack(
    { ...fullItem, title: "First\nSecond\r\nThird" },
    [],
    undefined,
  );
  expect(pack.split("\n")[0]).toBe("# forge-1: First Second Third");
  expect(pack).not.toContain("Orient packet for");
});

test("formatIssueOrientPack appends a recheck section after the existing record sections", () => {
  const recheck =
    "## Recheck\n\n- guide-a — src/a.ts — changed 2026-01-02T00:00:00+00:00 — record 2026-01-01\n";
  const pack = formatIssueOrientPack(fullItem, [], packet, recheck);
  const orientAt = pack.indexOf("# Orient packet for forge-1");
  const recheckAt = pack.indexOf("## Recheck");
  expect(orientAt).toBeGreaterThanOrEqual(0);
  expect(recheckAt).toBeGreaterThan(orientAt);
  expect(pack.endsWith(recheck)).toBe(true);
  const linkAt = pack.indexOf("[Guide A](forge-context://doc/guide-a)");
  expect(linkAt).toBeGreaterThanOrEqual(0);
  expect(linkAt).toBeLessThan(recheckAt);
});

test("orientItemFromShow reads the claim owner from session agent, then actor id", () => {
  const base = {
    id: "forge-1",
    title: "T",
    status: "open",
    labels: ["p1"],
    dependsOn: [],
  };
  const withAgent = orientItemFromShow({
    ...base,
    lease: {
      holder: {
        actor: { kind: "agent", id: "actor-1" },
        session: { id: "s-1", agent: "builder" },
      },
      expiresAt: "2026-12-12T01:00:00.000Z",
    },
  });
  expect(withAgent?.claim).toEqual({
    owner: "builder",
    sessionId: "s-1",
    expiresAt: "2026-12-12T01:00:00.000Z",
  });
  const withActor = orientItemFromShow({
    ...base,
    lease: {
      holder: {
        actor: { kind: "human", id: "local-cli" },
        session: { id: "s-2" },
      },
      expiresAt: "2026-12-12T02:00:00.000Z",
    },
  });
  expect(withActor?.claim).toEqual({
    owner: "local-cli",
    sessionId: "s-2",
    expiresAt: "2026-12-12T02:00:00.000Z",
  });
  expect(orientItemFromShow(base)?.claim).toBeUndefined();
  expect(orientItemFromShow({ ...base, kind: "epic", labels: "p1" })).toEqual({
    id: "forge-1",
    title: "T",
    status: "open",
    kind: "epic",
    labels: [],
    dependsOn: [],
  });
});

test("orientItemFromShow refuses unreadable show results", () => {
  expect(orientItemFromShow(undefined)).toBeUndefined();
  expect(orientItemFromShow({ title: "T", status: "open" })).toBeUndefined();
  expect(
    orientItemFromShow({ id: "forge-1", title: 3, status: "open" }),
  ).toBeUndefined();
  expect(
    orientItemFromShow({ id: "forge-1", title: "T", status: "" }),
  ).toBeUndefined();
});

test("orientLinksFromRecords keeps typed links in order and drops malformed rows", () => {
  const links = orientLinksFromRecords({
    records: [
      { value: { relation: "relates", url: "https://example.test/1" } },
      { value: { relation: "docs" } },
      { value: { url: "https://example.test/2" } },
      { value: "nope" },
      "nope",
      { value: { relation: "delivers", url: "https://example.test/3" } },
    ],
  });
  expect(links).toEqual([
    { relation: "relates", url: "https://example.test/1" },
    { relation: "delivers", url: "https://example.test/3" },
  ]);
  expect(orientLinksFromRecords(undefined)).toEqual([]);
  expect(orientLinksFromRecords({ records: "nope" })).toEqual([]);
});
