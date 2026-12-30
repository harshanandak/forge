import { expect, setDefaultTimeout, test } from "bun:test";
import {
  credentialStore,
  openCloudFiles,
  HOST_PIN_FILE,
  BACKUP_FILE,
  CREDENTIAL_FILE,
  PROJECT_CREDENTIAL_FILE,
} from "../../src/assembly/cloud-profile.ts";
import {
  deviceKeys,
  hostChangeCode,
  signingKeyFingerprint,
} from "../../src/assembly/login-enrollment.ts";
import {
  entry,
  sandbox,
  tokenFor,
  ORIGIN,
  OTHER_ORIGIN,
  PROJECT,
  PROJECT_ID,
} from "./cloud-fixture.ts";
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
      expect(files.read(PROJECT_CREDENTIAL_FILE)).toBeUndefined();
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

test.each([{ rollbackFails: false }, { rollbackFails: true }])(
  "saveProjects drops staged private keys on failure and keeps referenced handles when rollbackFails is $rollbackFails",
  async ({ rollbackFails }) => {
    const sb = sandbox({});
    try {
      const files = openCloudFiles(sb.home);
      const { handles, data } = memory();
      const saved = signed(oldKey);
      await credentialStore(files).save(saved);
      const previous = files.read(CREDENTIAL_FILE)!;
      if (!rollbackFails) files.write(BACKUP_FILE, previous);
      let credentialWrites = 0;
      const store = credentialStore(
        {
          ...files,
          write(name, text) {
            if (name === CREDENTIAL_FILE) {
              credentialWrites += 1;
              if (credentialWrites === 1) {
                files.write(name, text);
                throw new Error("sync");
              }
              if (rollbackFails) throw new Error("restore");
            }
            files.write(name, text);
          },
        },
        { handles },
      );
      await expect(
        store.saveProjects(ORIGIN, [
          {
            project: "beta",
            id: "bbbbbbbbbbbbbbbb",
            token: tokenFor("bbbbbbbbbbbbbbbb", "B".repeat(43)),
            device: saved.device,
            expiresAt: saved.expiresAt,
          },
        ]),
      ).rejects.toThrow(
        rollbackFails ? "private backup" : "could not be saved",
      );
      const current = files.read(CREDENTIAL_FILE)!;
      expect(files.read(BACKUP_FILE)).toBe(previous);
      expect(current === previous).toBe(!rollbackFails);
      const hasPrivateKey = [...data.values()].some((value) =>
        value.includes(saved.enrollment.privateKey),
      );
      expect(hasPrivateKey).toBe(rollbackFails);
      for (const [name, value] of data.entries())
        if (value.includes(saved.enrollment.privateKey))
          expect(current).toContain(name.split("/").at(-1)!);
    } finally {
      sb.close();
    }
  },
);

test("saveProjects drops staged private keys when migration falls back after handle store becomes unavailable", async () => {
  const sb = sandbox({});
  try {
    const files = openCloudFiles(sb.home);
    const { handles, data } = memory();
    const saved = signed(oldKey);
    await credentialStore(files).save(saved);
    const previous = files.read(CREDENTIAL_FILE)!;
    files.write(BACKUP_FILE, previous);
    let sets = 0;
    const store = credentialStore(files, {
      handles: {
        ...handles,
        set(name, value) {
          sets += 1;
          if (sets > 1)
            return Promise.resolve({
              kind: "unavailable",
              reason: "locked",
              remedy: "unlock",
            });
          return handles.set(name, value);
        },
      },
    });
    await store.saveProjects(ORIGIN, [
      {
        project: "beta",
        id: "bbbbbbbbbbbbbbbb",
        token: tokenFor("bbbbbbbbbbbbbbbb", "B".repeat(43)),
        device: saved.device,
        expiresAt: saved.expiresAt,
      },
    ]);
    expect(files.read(CREDENTIAL_FILE)).toBe(previous);
    expect(files.read(BACKUP_FILE)).toBe(previous);
    expect(files.read(PROJECT_CREDENTIAL_FILE)).toBeDefined();
    expect(
      [...data.values()].some((value) =>
        value.includes(saved.enrollment.privateKey),
      ),
    ).toBe(false);
  } finally {
    sb.close();
  }
});

test("save reports when the new host key was kept after a bind failure and plain retry finishes login", async () => {
  const sb = sandbox({});
  try {
    const files = openCloudFiles(sb.home);
    const { handles } = memory();
    const store = credentialStore(files, { handles });
    await store.save(signed(oldKey));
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
    const failed = await store
      .save(
        signed(newKey),
        () => {
          throw new Error("bind");
        },
        undefined,
        undefined,
        code,
        false,
        undefined,
        true,
      )
      .catch((error: unknown) => error);
    expect(String(failed)).toContain("new host key was kept");
    expect(String(failed)).toContain("forge auth login");
    expect(store.hostPin?.(target)?.signingPublicKey).toBe(newKey);
    await expect(
      store.save(
        signed(newKey),
        () => "created",
        undefined,
        undefined,
        code,
        false,
        undefined,
        true,
      ),
    ).rejects.toThrow("only valid when a host change occurred");
    const renewed = signed(newKey);
    expect(await store.save(renewed, () => "created")).toBe("created");
    expect(
      store.lookup(
        { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
        1800000000000,
      )?.id,
    ).toBe(renewed.id);
    expect(store.hostPin?.(target)?.signingPublicKey).toBe(newKey);
  } finally {
    sb.close();
  }
});

test("host-pins.json stays strict when a trailing-dot host appears alongside a valid host", () => {
  const sb = sandbox({});
  try {
    const files = openCloudFiles(sb.home);
    files.write(
      HOST_PIN_FILE,
      JSON.stringify({
        schema: 1,
        hosts: {
          [ORIGIN]: oldKey,
          [`${OTHER_ORIGIN}.`]: newKey,
        },
        projects: {},
      }),
    );
    expect(() => credentialStore(files).hostPin?.(target)).toThrow();
  } finally {
    sb.close();
  }
});
