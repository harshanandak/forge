import { expect, test } from "bun:test";
import {
  envelopeKid,
  openSlot,
  sealSlot,
  type SlotBinding,
  unwrapWithRecovery,
  wrapWithRecovery,
} from "../../../src/core/e2ee/envelope.ts";
import {
  createRecoveryKey,
  formatRecoveryKey,
  parseRecoveryKey,
} from "../../../src/core/e2ee/recovery-key.ts";

const timeout = 30_000;
const pmk = new Uint8Array(32).fill(7);
const otherPmk = new Uint8Array(32).fill(9);
const plaintext = new TextEncoder().encode(
  JSON.stringify({ title: "rotate the staging key", body: "private" }),
);
const binding: SlotBinding = {
  projectIdentity: "0b6f1c3e-4d2a-4f7b-9a51-3c2e8d7f6a10",
  collection: "record",
  slotKey: "r1",
  op: "put",
  revision: 2,
};

async function codeOf(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
  return undefined;
}

test(
  "a sealed slot opens to the same bytes and hides the plaintext",
  async () => {
    const envelope = await sealSlot(pmk, 3, 412, binding, plaintext);
    expect(Object.keys(envelope).sort()).toEqual([
      "alg",
      "ct",
      "iv",
      "kid",
      "originSeq",
      "salt",
      "v",
    ]);
    expect(envelope).toMatchObject({ v: 1, alg: "A256GCM", kid: 3 });
    expect(Buffer.from(envelope.salt, "base64url")).toHaveLength(32);
    expect(Buffer.from(envelope.iv, "base64url")).toHaveLength(12);
    expect(JSON.stringify(envelope)).not.toContain("staging");
    expect(envelopeKid(envelope)).toBe(3);
    expect(await openSlot(pmk, envelope, binding)).toEqual(plaintext);
  },
  timeout,
);

test(
  "two seals of one value use fresh salt and iv",
  async () => {
    const first = await sealSlot(pmk, 1, 1, binding, plaintext);
    const second = await sealSlot(pmk, 1, 1, binding, plaintext);
    expect(first.salt).not.toBe(second.salt);
    expect(first.iv).not.toBe(second.iv);
    expect(first.ct).not.toBe(second.ct);
  },
  timeout,
);

test.each([
  ["another project", { projectIdentity: "proj-b" }],
  ["another collection", { collection: "memory" }],
  ["another slot", { slotKey: "r2" }],
  ["another operation", { op: "delete" }],
  ["another revision", { revision: 1 }],
])(
  "a ciphertext replayed into %s fails closed",
  async (_label, change) => {
    const envelope = await sealSlot(pmk, 1, 5, binding, plaintext);
    expect(
      await codeOf(() => openSlot(pmk, envelope, { ...binding, ...change })),
    ).toBe("E2EE_AUTH_TAG_INVALID");
  },
  timeout,
);

test.each([
  ["kid", (e: Record<string, unknown>) => ({ ...e, kid: 4 })],
  ["originSeq", (e: Record<string, unknown>) => ({ ...e, originSeq: 6 })],
  ["salt", (e: Record<string, unknown>) => ({ ...e, salt: "A".repeat(43) })],
  ["iv", (e: Record<string, unknown>) => ({ ...e, iv: "A".repeat(16) })],
  [
    "ct",
    (e: Record<string, unknown>) => {
      const bytes = Buffer.from(String(e.ct), "base64url");
      bytes[0] = bytes[0]! ^ 1;
      return { ...e, ct: bytes.toString("base64url") };
    },
  ],
])(
  "a tampered %s fails closed",
  async (_label, tamper) => {
    const envelope = await sealSlot(pmk, 1, 5, binding, plaintext);
    expect(await codeOf(() => openSlot(pmk, tamper(envelope), binding))).toBe(
      "E2EE_AUTH_TAG_INVALID",
    );
  },
  timeout,
);

test(
  "a wrong project key fails closed",
  async () => {
    const envelope = await sealSlot(pmk, 1, 5, binding, plaintext);
    expect(await codeOf(() => openSlot(otherPmk, envelope, binding))).toBe(
      "E2EE_AUTH_TAG_INVALID",
    );
  },
  timeout,
);

test(
  "an envelope opens identically after two host moves because nothing host-scoped is bound",
  async () => {
    const envelope = await sealSlot(pmk, 2, 9, binding, plaintext);
    const firstRestore = JSON.parse(JSON.stringify(envelope)) as unknown;
    const secondRestore = JSON.parse(JSON.stringify(firstRestore)) as unknown;
    expect(await openSlot(pmk, firstRestore, binding)).toEqual(plaintext);
    expect(await openSlot(pmk, secondRestore, binding)).toEqual(plaintext);
  },
  timeout,
);

test.each([
  ["a non-object", "nope"],
  ["an extra field", { extra: 1 }],
  ["another version", { v: 2 }],
  ["another algorithm", { alg: "C20P" }],
  ["a fractional kid", { kid: 1.5 }],
  ["a short salt", { salt: "AAAA" }],
  ["a non-canonical iv", { iv: "AAAAAAAAAAAAAAA=" }],
  ["a truncated ct", { ct: "AAAA" }],
])(
  "%s is refused as a malformed envelope",
  async (_label, change) => {
    const envelope = await sealSlot(pmk, 1, 5, binding, plaintext);
    const value =
      typeof change === "string" ? change : { ...envelope, ...change };
    expect(await codeOf(() => openSlot(pmk, value, binding))).toBe(
      "E2EE_ENVELOPE_INVALID",
    );
  },
  timeout,
);

test(
  "slot inputs and key sizes are checked before any crypto runs",
  async () => {
    expect(
      await codeOf(() =>
        sealSlot(new Uint8Array(16), 1, 1, binding, plaintext),
      ),
    ).toBe("INPUT_INVALID");
    expect(await codeOf(() => sealSlot(pmk, -1, 1, binding, plaintext))).toBe(
      "INPUT_INVALID",
    );
    expect(
      await codeOf(() =>
        sealSlot(pmk, 1, 1, { ...binding, slotKey: "" }, plaintext),
      ),
    ).toBe("INPUT_INVALID");
  },
  timeout,
);

test(
  "a Recovery Key formats with a checksum, survives typing slips and refuses typos",
  () => {
    const key = createRecoveryKey();
    const text = formatRecoveryKey(key);
    expect(text).toMatch(/^FRG1(-[0-9A-HJKMNP-TV-Z]{4}){14}$/);
    expect(parseRecoveryKey(text)).toEqual(key);
    expect(
      parseRecoveryKey(
        text.toLowerCase().replaceAll("-", " ").replaceAll("1", "l"),
      ),
    ).toEqual(key);
    const last = text.at(-1)!;
    const typo = text.slice(0, -1) + (last === "0" ? "2" : "0");
    for (const bad of [typo, text.slice(0, -5), "FRG2" + text.slice(4), "x"])
      expect(() => parseRecoveryKey(bad)).toThrow("RECOVERY_KEY_INVALID");
  },
  timeout,
);

test(
  "a Recovery Key wraps and unwraps key material for one project only",
  async () => {
    const recoveryKey = parseRecoveryKey(
      formatRecoveryKey(createRecoveryKey()),
    );
    const blob = await wrapWithRecovery(
      recoveryKey,
      binding.projectIdentity,
      pmk,
    );
    expect(JSON.stringify(blob)).not.toContain(
      Buffer.from(pmk).toString("base64url"),
    );
    expect(
      await unwrapWithRecovery(recoveryKey, binding.projectIdentity, blob),
    ).toEqual(pmk);
    expect(
      await codeOf(() =>
        unwrapWithRecovery(createRecoveryKey(), binding.projectIdentity, blob),
      ),
    ).toBe("E2EE_AUTH_TAG_INVALID");
    expect(
      await codeOf(() => unwrapWithRecovery(recoveryKey, "proj-b", blob)),
    ).toBe("E2EE_AUTH_TAG_INVALID");
    expect(
      await codeOf(() =>
        unwrapWithRecovery(recoveryKey, binding.projectIdentity, {
          ...blob,
          kid: 1,
        }),
      ),
    ).toBe("E2EE_ENVELOPE_INVALID");
  },
  timeout,
);
