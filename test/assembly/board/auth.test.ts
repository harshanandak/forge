import { expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateExclusive } from "../../../src/adapters/fs/durable-io.ts";
import { boardTokens } from "../../../src/assembly/board/auth.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";

const day = 86_400_000;
const epoch = Date.parse("2026-11-01T00:00:00Z");
const writer = { kind: "human", id: "local-cli" } as const;
const namespace = "~builtin/board";

async function fixture(run: (state: StateOwner, root: string) => void) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "forge-board-auth-"));
  const local = LocalState.deviceRecords(join(root, "device"));
  try {
    const state = await local.open(true);
    if (!state) throw new Error("Device state fixture unavailable");
    run(state, root);
  } finally {
    await local.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test.skipIf(process.platform !== "linux")(
  "Board device state keeps only the hash and authenticates until expiry or revocation",
  () =>
    fixture((state, root) => {
      let time = epoch;
      const project = randomUUID();
      const tokens = boardTokens(state, project, () => time);
      const path = join(root, "token");
      const publish = (bytes: Uint8Array) =>
        createPrivateExclusive(path, bytes);
      const { durability, ...created } = tokens.create(
        "builder",
        "agent",
        writer,
        publish,
      );
      const token = readFileSync(path, "utf8");
      expect(statSync(path).mode & 0o7777).toBe(0o600);
      expect(() => tokens.create("builder", "agent", writer, publish)).toThrow(
        "Private file",
      );
      expect(readFileSync(path, "utf8") === token).toBe(true);
      expect(durability).toBe("confirmed");
      expect(/^fbt_[A-Za-z0-9_-]{43}$/.test(token)).toBe(true);
      expect(created.principal).toBe("forge:agent:builder");
      expect(created.expiresAt).toBe(new Date(epoch + 30 * day).toISOString());
      const hash = createHash("sha256").update(token).digest("hex");
      for (const records of [state.list(namespace), state.events(namespace)]) {
        const persisted = JSON.stringify(records);
        expect(persisted.includes(token)).toBe(false);
        expect(persisted.includes(hash)).toBe(true);
      }

      const authorization = `Bearer ${token}`;
      const reader = boardTokens(state, project, () => time);
      const authenticated = reader.authenticate(authorization);
      const listed = tokens.list();
      for (const result of [created, authenticated, listed]) {
        const output = JSON.stringify(result) ?? "";
        expect(output.includes(token) || output.includes(hash)).toBe(false);
      }
      expect(authenticated).toEqual(created);
      expect(listed).toEqual([created]);
      expect(
        boardTokens(state, randomUUID(), () => time).authenticate(
          authorization,
        ),
      ).toBeUndefined();
      expect(reader.authenticate(authorization + "\n")).toBeUndefined();
      time += 30 * day - 1;
      expect(reader.authenticate(authorization)?.id).toBe(created.id);
      time++;
      expect(reader.authenticate(authorization)).toBeUndefined();
      time = epoch;
      expect(tokens.revoke(created.id, writer)).toBe(true);
      expect(tokens.revoke(created.id, writer)).toBe(false);
      expect(reader.authenticate(authorization)).toBeUndefined();
    }),
  5_000,
);

test.skipIf(process.platform !== "linux")(
  "A failed Board token commit rolls back the private file and leaves no active token",
  () =>
    fixture((state, root) => {
      const path = join(root, "token");
      const tokens = boardTokens(state, randomUUID());
      let fileExistedAtCommit = false;
      const put = spyOn(state, "put").mockImplementation(() => {
        fileExistedAtCommit = existsSync(path);
        throw new Error("Injected commit failure");
      });
      try {
        expect(() =>
          tokens.create("worker", "agent", writer, (bytes) =>
            createPrivateExclusive(path, bytes),
          ),
        ).toThrow("Could not store the Board token.");
      } finally {
        put.mockRestore();
      }
      expect(fileExistedAtCommit).toBe(true);
      expect(existsSync(path)).toBe(false);
      expect(tokens.list()).toEqual([]);
      expect(state.events(namespace)).toEqual([]);
    }),
  5_000,
);

test.skipIf(process.platform !== "linux")(
  "Board authentication skips non-string stored hashes without breaking other tokens",
  () =>
    fixture((state) => {
      const project = randomUUID();
      const tokens = boardTokens(state, project, () => epoch);
      let token = "";
      const { durability: _, ...created } = tokens.create(
        "builder",
        "agent",
        writer,
        (bytes) => {
          token = Buffer.from(bytes).toString("ascii");
          return { durability: "confirmed", release() {}, rollback() {} };
        },
      );
      state.put(
        namespace,
        `token/${project}/${created.id}`,
        {
          ...created,
          hash: [createHash("sha256").update(token).digest("hex")],
        },
        writer,
        { expectRevision: 1 },
      );
      expect(tokens.authenticate(`Bearer ${token}`)).toBeUndefined();
    }),
  5_000,
);

test.skipIf(process.platform !== "linux")(
  "Bearer-shaped legacy metadata cannot be returned or copied into revocation events",
  () =>
    fixture((state) => {
      const project = randomUUID();
      const tokens = boardTokens(state, project, () => epoch);
      const token = `fbt_${"a".repeat(43)}`;
      const hash = createHash("sha256").update(token).digest("hex");
      for (const field of ["name", "principal"]) {
        const id = randomUUID();
        const key = `token/${project}/${id}`;
        state.put(
          namespace,
          key,
          {
            id,
            name: "builder",
            principal: "forge:agent:builder",
            kind: "agent",
            expiresAt: new Date(epoch + day).toISOString(),
            revoked: false,
            hash,
            [field]: `copy.${token}.copy`,
          },
          writer,
          { expectRevision: 0 },
        );
        expect(JSON.stringify(tokens.list()).includes(token)).toBe(false);
        expect(tokens.authenticate(`Bearer ${token}`) === undefined).toBe(true);
        expect(tokens.revoke(id, writer)).toBe(false);
        expect(state.get(namespace, key)?.revision).toBe(1);
      }
    }),
  5_000,
);

test.skipIf(process.platform !== "linux")(
  "A null Board token row cannot block authentication or be revoked",
  () =>
    fixture((state) => {
      const project = randomUUID();
      const tokens = boardTokens(state, project, () => epoch);
      let token = "";
      const { durability: _, ...created } = tokens.create(
        "builder",
        "agent",
        writer,
        (bytes) => {
          token = Buffer.from(bytes).toString("ascii");
          return { durability: "confirmed", release() {}, rollback() {} };
        },
      );
      const id = "ffffffff-ffff-4fff-bfff-ffffffffffff";
      const key = `token/${project}/${id}`;
      state.put(namespace, key, null, writer, { expectRevision: 0 });
      expect(tokens.authenticate(`Bearer ${token}`)).toEqual(created);
      expect(tokens.revoke(id, writer)).toBe(false);
      expect(state.get(namespace, key)?.revision).toBe(1);
    }),
  5_000,
);

test.skipIf(process.platform !== "linux")(
  "Board core returns a committed token receipt when file release fails",
  () =>
    fixture((state, root) => {
      const tokens = boardTokens(state, randomUUID());
      const path = join(root, "token");
      const warning = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { durability, ...metadata } = tokens.create(
          "builder",
          "agent",
          writer,
          (bytes) => {
            const handle = createPrivateExclusive(path, bytes);
            return {
              ...handle,
              release() {
                handle.release();
                throw new Error("Injected release failure");
              },
            };
          },
        );
        expect(durability).toBe("confirmed");
        expect(warning).toHaveBeenCalledWith(
          "Could not close Board token file handles.",
        );
        expect(
          tokens.authenticate(`Bearer ${readFileSync(path, "utf8")}`),
        ).toEqual(metadata);
      } finally {
        warning.mockRestore();
      }
    }),
  5_000,
);
