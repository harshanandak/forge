import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import type { WindowsSecurityReader } from "../../src/contract/windows-security.ts";
import {
  decodeWindowsDescriptor,
  readSid,
} from "../../src/core/windows-security-read.ts";
import { verifyWindowsDescriptor } from "../../src/core/windows-security.ts";
import { fixtures as portableFixtures } from "./protect-windows-fixture.ts";
import {
  nativeFixtures,
  type HandleProbe,
} from "./protect-windows-native-fixture.ts";
import { reference, type DiskRequest } from "./protect-windows-reference.ts";

test.skipIf(process.platform !== "win32")(
  "portable fixture construction starts zero PowerShell processes",
  () => {
    const launches: string[] = [];
    const fixture = portableFixtures((...args) => {
      launches.push(win32.basename(args[0]).toLowerCase());
      return spawnSync(...args);
    });
    for (const { row, variant, request } of fixture.cases) {
      if (
        ![
          "null DACL",
          "absent DACL",
          "callback allow",
          "callback deny",
          "object allow",
          "object deny",
        ].includes(variant)
      )
        continue;
      const bytes = Buffer.from(
        Object.values(request.descriptors)[
          row === "23" || row === "25" ? 1 : 0
        ]!.bytes,
        "base64",
      );
      const acl = bytes.readUInt32LE(16);
      console.log(
        "DOTNET FIXTURE",
        row,
        variant,
        bytes.subarray(0, 20).toString("hex"),
        acl ? bytes.subarray(acl).toString("hex") : "",
      );
    }
    expect(launches.filter((file) => file === "powershell.exe")).toHaveLength(
      0,
    );
  },
  60_000,
);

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
