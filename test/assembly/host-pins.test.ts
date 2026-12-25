import { expect, setDefaultTimeout, test } from "bun:test";
import {
  credentialStore,
  openCloudFiles,
  HOST_PIN_FILE,
  BACKUP_FILE,
  CREDENTIAL_FILE,
} from "../../src/assembly/cloud-profile.ts";
import {
  deviceKeys,
  hostChangeCode,
  signingKeyFingerprint,
} from "../../src/assembly/login-enrollment.ts";
import { entry, sandbox, ORIGIN, PROJECT } from "./cloud-fixture.ts";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";

setDefaultTimeout(5_000);

const target = { origin: ORIGIN, project: PROJECT };
const oldKey = Buffer.alloc(32, 1).toString("base64url");
const newKey = Buffer.alloc(32, 2).toString("base64url");
function signed(signingPublicKey: string) {
  const keys = deviceKeys();
  const saved = entry(1800000000000);
  return {
    ...saved,
    enrollment: {
      signingPublicKey,
      privateKey: keys.privateKey,
      signature: Array<number>(64).fill(1),
      binding: {
        ...target,
        issuer: ORIGIN,
        kid: "first",
        projectId: "incarnation",
        zoneId: "org",
        assignmentGeneration: 1,
        deviceId: saved.device,
        credentialId: saved.id,
        deviceKeyId: keys.deviceKeyId,
        principalId: "owner",
        iat: 1800000000,
        exp: 1800003600,
      },
    },
  };
}
function memory() {
  const data = new Map<string, string>();
  const handles: ForgeHandleStore = {
    backend: "memory",
    get: (name) => Promise.resolve(data.get(name)),
    set: (name, value) => {
      data.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      data.delete(name);
      return Promise.resolve(true);
    },
  };
  return { handles, data };
}
test("stored pins reject HTTP origins", () => {
  const sb = sandbox({});
  try {
    const files = openCloudFiles(sb.home);
    files.write(
      HOST_PIN_FILE,
      JSON.stringify({
        schema: 1,
        hosts: { "http://localhost": oldKey },
        projects: {},
      }),
    );
    expect(() => credentialStore(files).hostPin?.(target)).toThrow();
  } finally {
    sb.close();
  }
});
test("a throwing pin callback keeps the saved credential handle", async () => {
  const sb = sandbox({});
  try {
    const { handles, data } = memory();
    const store = credentialStore(openCloudFiles(sb.home), { handles });
    await expect(
      store.save(
        signed(oldKey),
        () => "created",
        undefined,
        undefined,
        undefined,
        false,
        () => {
          throw new Error("callback");
        },
      ),
    ).rejects.toThrow("could not be saved");
    expect(data.size).toBe(1);
  } finally {
    sb.close();
  }
});
test("accepted host key survives bind failure and failed credential rollback", async () => {
  const sb = sandbox({});
  try {
    const files = openCloudFiles(sb.home);
    const { handles } = memory();
    let bound = false;
    let rollback = false;
    const store = credentialStore(
      {
        ...files,
        write(name, text) {
          if (bound && name === CREDENTIAL_FILE) {
            rollback = true;
            throw new Error("rollback");
          }
          files.write(name, text);
        },
      },
      { handles },
    );
    await store.save(signed(oldKey));
    const previous = files.read(CREDENTIAL_FILE);
    const code = hostChangeCode({
      ...target,
      oldKeyFingerprint: signingKeyFingerprint(oldKey),
      newKeyFingerprint: signingKeyFingerprint(newKey),
      oldProjectId: "incarnation",
      newProjectId: "incarnation",
      oldZoneId: "org",
      newZoneId: "org",
      oldGeneration: 1,
      newGeneration: 1,
    });
    await expect(
      store.save(
        signed(newKey),
        () => {
          expect(files.read(CREDENTIAL_FILE)).not.toBe(previous);
          bound = true;
          throw new Error("bind");
        },
        undefined,
        undefined,
        code,
        false,
        undefined,
        true,
      ),
    ).rejects.toThrow();
    expect(bound).toBe(true);
    expect(rollback).toBe(true);
    expect(store.hostPin?.(target)?.signingPublicKey).toBe(newKey);
  } finally {
    sb.close();
  }
});
test.each([{ rollbackFails: true }, { rollbackFails: false }])(
  "a failed save keeps only recoverable credentials when rollbackFails is $rollbackFails",
  async ({ rollbackFails }) => {
    const sb = sandbox({});
    try {
      const files = openCloudFiles(sb.home);
      const { handles, data } = memory();
      const saved = entry(1800000000000);
      await credentialStore(files).save(saved);
      const previous = files.read(CREDENTIAL_FILE)!;
      let bound = false;
      const store = credentialStore(
        {
          ...files,
          write(name, text) {
            if (rollbackFails && bound && name === CREDENTIAL_FILE)
              throw new Error("rollback");
            files.write(name, text);
          },
        },
        { handles },
      );
      await expect(
        store.save(signed(oldKey), () => {
          bound = true;
          throw new Error("bind");
        }),
      ).rejects.toThrow(
        rollbackFails ? "private backup" : "could not be saved",
      );
      expect(bound).toBe(true);
      const current = files.read(CREDENTIAL_FILE)!;
      expect(files.read(BACKUP_FILE)).toBe(
        rollbackFails ? previous : undefined,
      );
      expect(current === previous).toBe(!rollbackFails);
      expect(data.size).toBe(rollbackFails ? 1 : 0);
      for (const name of data.keys())
        expect(current).toContain(name.split("/").at(-1)!);
    } finally {
      sb.close();
    }
  },
);
test("saving an accepted host key without a person attending changes no file", async () => {
  const sb = sandbox({});
  try {
    const files = openCloudFiles(sb.home);
    const store = credentialStore(files, { handles: memory().handles });
    await store.save(signed(oldKey));
    const saved = () => [
      files.read(HOST_PIN_FILE),
      files.read(CREDENTIAL_FILE),
    ];
    const before = saved();
    const code = hostChangeCode({
      ...target,
      oldKeyFingerprint: signingKeyFingerprint(oldKey),
      newKeyFingerprint: signingKeyFingerprint(newKey),
      oldProjectId: "incarnation",
      newProjectId: "incarnation",
      oldZoneId: "org",
      newZoneId: "org",
      oldGeneration: 1,
      newGeneration: 1,
    });
    await expect(
      store.save(
        signed(newKey),
        () => "created",
        undefined,
        undefined,
        code,
        false,
        undefined,
        false,
      ),
    ).rejects.toThrow("own terminal");
    expect(saved()).toEqual(before);
  } finally {
    sb.close();
  }
});
