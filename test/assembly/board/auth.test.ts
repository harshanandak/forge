import { expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateExclusive } from "../../../src/adapters/fs/durable-io.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { boardTokens } from "../../../src/assembly/board/auth.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import type { PrivateCreation } from "../../../src/ports/private-creation.ts";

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

async function inMemory(run: (state: StateOwner) => void) {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    const state = new StateOwner(opened.handle.value, { now: () => epoch });
    state.initialize();
    run(state);
  } finally {
    await opened.handle.close();
  }
}

const confirmation: PrivateCreation = {
  durability: "confirmed",
  release() {},
  rollback() {},
};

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
      const count = state.events(namespace).length;
      time = epoch;
      expect(tokens.authenticate(authorization)).toBeUndefined();
      expect(state.events(namespace)).toHaveLength(count);
      expect(tokens.list()).toEqual([{ ...created, revoked: true }]);
      expect(tokens.revoke(created.id, writer)).toBe(false);
      expect(reader.authenticate(authorization)).toBeUndefined();
    }),
  5_000,
);

test(
  "forge-2372: a failed store commit preserves the storage error and leaves the output available for retry",
  () =>
    inMemory((state) => {
      const tokens = boardTokens(state, "project", () => epoch);
      const storageError = new Error("Injected storage write failure");
      const put = spyOn(state, "put").mockImplementationOnce(() => {
        throw storageError;
      });
      let file: string | undefined;
      const publish = (bytes: Uint8Array): PrivateCreation => {
        if (file) throw new Error("Output already exists");
        file = Buffer.from(bytes).toString("ascii");
        return {
          ...confirmation,
          rollback() {
            throw new Error("Injected quarantine directory failure");
          },
        };
      };
      try {
        expect(() => tokens.create("worker", "agent", writer, publish)).toThrow(
          storageError,
        );
      } finally {
        put.mockRestore();
      }
      expect(file === undefined).toBe(true);
      expect(tokens.list()).toEqual([]);
      expect(state.events(namespace)).toEqual([]);
      const { durability: _, ...created } = tokens.create(
        "worker",
        "agent",
        writer,
        publish,
      );
      expect(tokens.authenticate(`Bearer ${file}`)).toEqual(created);
    }),
  5_000,
);

test(
  "forge-2373: an interruption after publishing leaves an authenticating file and a recoverable retry",
  () =>
    inMemory((state) => {
      const tokens = boardTokens(state, "project", () => epoch);
      let file: string | undefined;
      const publish = (bytes: Uint8Array): PrivateCreation => {
        if (file)
          throw new ForgeFailure(
            {
              code: "ACCOUNT_INTEGRITY",
              message: "Private file exists",
              retry: "never",
            },
            "private-create-conflict",
          );
        file = Buffer.from(bytes).toString("ascii");
        throw new Error("Injected interruption after publication");
      };
      expect(() => tokens.create("worker", "agent", writer, publish)).toThrow();
      const reader = boardTokens(state, "project", () => epoch);
      const accepted = reader.authenticate(`Bearer ${file}`);
      if (!accepted)
        throw new Error("Could not authenticate the published token");
      expect(accepted.name).toBe("worker");
      let failure: unknown;
      try {
        tokens.create("worker", "agent", writer, publish);
      } catch (error) {
        failure = error;
      }
      if (!(failure instanceof ForgeFailure))
        throw new Error("Expected a file conflict");
      expect(failure.error.code).toBe("ACCOUNT_INTEGRITY");
      expect(failure.error.repair).toContain("new output path");
      expect(reader.authenticate(`Bearer ${file}`)).toEqual(accepted);
      expect(reader.list()).toEqual([accepted]);
    }),
  5_000,
);

test(
  "forge-2374: the losing concurrent revoke sees the revoked row and returns false",
  () =>
    inMemory((state) => {
      const tokens = boardTokens(state, "project", () => epoch);
      const peer = boardTokens(state, "project", () => epoch);
      const { id } = tokens.create(
        "worker",
        "agent",
        writer,
        () => confirmation,
      );
      const commit = state.put.bind(state);
      const put = spyOn(state, "put").mockImplementationOnce((...args) => {
        expect(peer.revoke(id, writer)).toBe(true);
        return commit(...args);
      });
      try {
        expect(tokens.revoke(id, writer)).toBe(false);
      } finally {
        put.mockRestore();
      }
      expect(state.events(namespace)).toHaveLength(2);
      expect(tokens.list()).toMatchObject([{ id, revoked: true }]);
    }),
  5_000,
);

test(
  "forge-2375: a token that expires during the store read is refused",
  () =>
    inMemory((state) => {
      let time = epoch;
      let authorization = "";
      const tokens = boardTokens(state, "project", () => time);
      const { id } = tokens.create("worker", "agent", writer, (bytes) => {
        authorization = `Bearer ${Buffer.from(bytes).toString("ascii")}`;
        return confirmation;
      });
      time += 30 * day - 1;
      expect(tokens.authenticate(authorization)?.id).toBe(id);
      const read = state.list.bind(state);
      const list = spyOn(state, "list").mockImplementationOnce((...args) => {
        const rows = read(...args);
        time++;
        return rows;
      });
      try {
        expect(tokens.authenticate(authorization)).toBeUndefined();
      } finally {
        list.mockRestore();
      }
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

test(
  "An expired token is refused even when its revocation cannot be saved",
  () =>
    inMemory((state) => {
      let authorization = "";
      const tokens = boardTokens(state, "project", () => epoch);
      tokens.create("worker", "agent", writer, (bytes) => {
        authorization = `Bearer ${Buffer.from(bytes).toString("ascii")}`;
        return confirmation;
      });
      const reader = boardTokens(state, "project", () => epoch + 30 * day);
      const put = spyOn(state, "put").mockImplementationOnce(() => {
        throw new Error("Injected storage write failure");
      });
      try {
        expect(reader.authenticate(authorization)).toBeUndefined();
        expect(put).toHaveBeenCalledTimes(1);
      } finally {
        put.mockRestore();
      }
    }),
  5_000,
);
