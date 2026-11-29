import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import type { WindowsSecurityReader } from "../../src/contract/windows-security.ts";
import {
  decodeWindowsDescriptor,
  readSid,
} from "../../src/core/windows-security-read.ts";
import { verifyWindowsDescriptor } from "../../src/core/windows-security.ts";
import { currentUserSid } from "./protect-windows-bytes.fixture.ts";
import {
  dotNetDescriptors,
  encodedDescriptors,
  fixtures as portableFixtures,
  recipes,
} from "./protect-windows-fixture.ts";
import {
  nativeFixtures,
  type HandleProbe,
} from "./protect-windows-native-fixture.ts";
import { reference, type DiskRequest } from "./protect-windows-reference.ts";

function provePortableFixtures() {
  const launch = spyOn(childProcess, "spawnSync");
  let fixture;
  try {
    fixture = portableFixtures();
    expect(launch.mock.calls).toHaveLength(1);
    const [file, args, options] = launch.mock.calls[0]!;
    expect(win32.isAbsolute(file)).toBe(true);
    expect(win32.basename(file).toLowerCase()).toBe("whoami.exe");
    expect(args).toEqual(["/user", "/fo", "csv", "/nh"]);
    expect(options?.timeout).toBe(5_000);
  } finally {
    launch.mockRestore();
  }
  const { user } = fixture;
  if (process.env.GITHUB_JOB !== "hub-windows-acl") return;
  const samples = recipes();
  const actual = encodedDescriptors(user, samples);
  const expected = dotNetDescriptors(samples);
  const decode = (bytes: string) => Buffer.from(bytes, "base64");
  expect(expected.cases).toHaveLength(87);
  expect(user).toEqual(decode(expected.user));
  expect(decode(actual.safe)).toEqual(decode(expected.safe));
  expect(actual.cases.map(decode)).toEqual(expected.cases.map(decode));
  expect(fixture.cases).toHaveLength(samples.length);
  for (const [index, recipe] of samples.entries()) {
    const { path, descriptors } = fixture.cases[index]!.request;
    const parent = win32.dirname(path);
    const root = win32.parse(path).root;
    const slots = [path, parent, win32.dirname(parent), root];
    const caseDepth = recipe.depth ?? 0;
    const wanted = slots.flatMap((slot, depth) => {
      const usesCase = depth === caseDepth;
      if (usesCase && recipe.inject === "read") return [];
      if (depth === 0 && recipe.shape && recipe.shape !== "file") return [];
      const directory = depth !== 0 || recipe.shape !== "file";
      const bytes = usesCase ? expected.cases[index]! : expected.safe;
      return [[slot, directory, decode(bytes)]];
    });
    const assembled = Object.entries(descriptors).map(([slot, entry]) => [
      slot,
      entry.directory,
      decode(entry.bytes),
    ]);
    expect(assembled, `row ${recipe.row} ${recipe.variant}`).toEqual(wanted);
  }
  console.log(
    "DOTNET BYTE PARITY: safe descriptor, SID, 87 catalog cases and 87 requests",
  );
}

test.skipIf(process.platform !== "win32")(
  "portable fixture construction starts zero PowerShell processes",
  provePortableFixtures,
  60_000,
);

for (const mutation of [
  "extra setup",
  "safe split-mask target",
  "ordinary deny at object-deny depth",
]) {
  test.skipIf(
    process.platform !== "win32" ||
      process.env.GITHUB_JOB !== "hub-windows-acl",
  )(
    `fixture proof mutation: ${mutation}`,
    () => {
      process.env.FORGE_ACL_PROOF_MUTATION = mutation;
      try {
        provePortableFixtures();
      } finally {
        delete process.env.FORGE_ACL_PROOF_MUTATION;
      }
    },
    60_000,
  );
}

test("ACL identity and oracle reject unsuccessful children", () => {
  const stdout = '"a, ""b""","S-1-5-32-545"\r\n';
  const normalExit = { pid: 1, status: 0, signal: null, stderr: "" };
  const success = { ...normalExit, output: [], stdout };
  expect(currentUserSid(() => success).toString("hex")).toBe(
    "01020000000000052000000021020000",
  );
  const badExits = [
    { status: 1 },
    { status: null },
    { error: new Error("ETIMEDOUT") },
    { stderr: "error" },
  ];
  for (const failure of [
    ...badExits,
    { stdout: stdout + stdout },
    { stdout: stdout + "\n" },
    { stdout: stdout.replace("545", "4294967296") },
    { stdout: "S-1-5-32-545" },
  ]) {
    expect(() => currentUserSid(() => ({ ...success, ...failure }))).toThrow();
  }
  const oracle = spyOn(childProcess, "spawnSync");
  try {
    for (const failure of badExits) {
      oracle.mockReturnValueOnce({ ...success, ...failure });
      expect(() => reference([])).toThrow("PowerShell fixture failed");
    }
    expect(oracle).toHaveBeenCalledTimes(badExits.length);
  } finally {
    oracle.mockRestore();
  }
}, 5_000);

const adapter = new URL(
  "../../src/adapters/windows-security.ts",
  import.meta.url,
);

function withReadFault(
  reader: WindowsSecurityReader,
  request: DiskRequest,
): WindowsSecurityReader {
  return {
    user: () => reader.user(),
    read(path, directory) {
      if (path !== request.fault) return reader.read(path, directory);
      if (!request.bytes)
        throw new Error("Injected security descriptor failure");
      return Buffer.from(request.bytes, "base64");
    },
  };
}

function readsEmptyAncestor(probe: HandleProbe, owner: string): boolean {
  if (probe.OpenError || probe.AclError || !probe.Descriptor) return false;
  const directory =
    probe.KindError === 0 && probe.Directory && probe.ReparseError === 4390;
  const descriptor = decodeWindowsDescriptor(
    Buffer.from(probe.Descriptor, "base64"),
  );
  return (
    directory && descriptor.owner === owner && descriptor.dacl?.length === 0
  );
}

test.skipIf(process.platform !== "win32")(
  "Windows same-handle ACL reader matches PowerShell across rows 01–29",
  async () => {
    const reader = existsSync(adapter)
      ? await (
          (await import(adapter.href)) as {
            windowsSecurityReader(): Promise<WindowsSecurityReader>;
          }
        ).windowsSecurityReader()
      : undefined;
    const fixtures = await nativeFixtures();
    try {
      const oracle = reference(fixtures.cases.map(({ request }) => request));
      expect(oracle).toHaveLength(fixtures.cases.length);
      const observations = fixtures.cases.map(
        ({ row, variant, request, expected, stored }, index) => ({
          row,
          variant,
          expected,
          stored,
          reference: oracle[index]!.ok,
          native: reader
            ? verifyWindowsDescriptor(
                withReadFault(reader, request),
                request.path,
                request.kind,
                request.chain,
              )
            : "native reader absent",
        }),
      );
      for (const result of observations) console.log(JSON.stringify(result));
      const emptyAncestor = fixtures.cases.find(
        ({ row }) => row === "26",
      )?.probe;
      if (!emptyAncestor)
        throw new Error("Missing empty ancestor handle probe");
      const readControl = readsEmptyAncestor(
        emptyAncestor.readControl,
        emptyAncestor.owner,
      );
      const withAttributes = readsEmptyAncestor(
        emptyAncestor.withAttributes,
        emptyAncestor.owner,
      );
      const overlapped = readsEmptyAncestor(
        emptyAncestor.overlapped,
        emptyAncestor.owner,
      );
      const nativeOpen = readsEmptyAncestor(
        emptyAncestor.nativeOpen,
        emptyAncestor.owner,
      );
      console.log(
        JSON.stringify({
          row: "26",
          handleProbe: emptyAncestor,
          readControl,
          withAttributes,
          overlapped,
          nativeOpen,
        }),
      );
      expect(observations.map(({ reference }) => reference)).toEqual(
        observations.map(({ expected }) => expected),
      );
      const user = reader!.user();
      const me = readSid(user, 0, user.length).sid;
      for (const [
        index,
        { variant, request, stored },
      ] of fixtures.cases.entries()) {
        if (!variant.endsWith("junction")) continue;
        const bytes = stored.at(-1)!;
        const link = decodeWindowsDescriptor(Buffer.from(bytes, "base64"));
        expect([
          link.owner,
          link.protectedDacl,
          link.dacl?.map(({ type, mask, sid }) => [type, mask, sid]),
        ]).toEqual([me, true, [[0, 0x1f01ff, me]]]);
        const linkDescriptor = withReadFault(reader!, {
          ...request,
          fault: request.path,
          bytes,
        });
        expect(
          verifyWindowsDescriptor(
            linkDescriptor,
            request.path,
            request.kind,
            request.chain,
          ),
        ).toBe(true);
        const { native, reference } = observations[index]!;
        expect([variant, native, reference]).toEqual([variant, false, false]);
        expect(() => reader!.read(request.path, true)).toThrow(
          "Cannot verify Windows reparse status: 0",
        );
      }
      expect(readControl || withAttributes || overlapped || nativeOpen).toBe(
        true,
      );
      expect(observations.map(({ native }) => native)).toEqual(
        observations.map(({ reference }) => reference),
      );
      const rows = [
        ...new Set(observations.map(({ row }) => Number.parseInt(row, 10))),
      ].sort((a, b) => a - b);
      expect(rows).toEqual(Array.from({ length: 29 }, (_, index) => index + 1));
      console.log(
        `NATIVE COVERED ${rows.length} OF 29: ${observations.length} cases`,
      );
    } finally {
      await fixtures.close();
    }
  },
  60_000,
);
