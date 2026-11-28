import { text } from "node:stream/consumers";
import { windowsDirectoryCreator } from "../adapters/windows-security.ts";
import { verifyWindowsDescriptor } from "./windows-security.ts";
import {
  createPrivateWindowsDirectory,
  createPrivateWindowsFile,
  type CreationClock,
  hardenPrivateWindowsFile,
} from "./windows-security-create.ts";

type Native = Awaited<ReturnType<typeof windowsDirectoryCreator>>;
type Request = {
  readonly path: string;
  readonly kind: "dir" | "file";
  readonly clock: CreationClock;
};
type Operation = (native: Native, request: Request) => boolean | string;

const operations: Readonly<Record<string, Operation>> = {
  verify: (native, { path, kind }) =>
    verifyWindowsDescriptor(native, path, kind, false),
  "verify-chain": (native, { path }) =>
    verifyWindowsDescriptor(native, path, "dir", true),
  "create-dir": (native, { path, clock }) =>
    createPrivateWindowsDirectory(native, path, clock),
  "create-file": (native, { path, clock }) =>
    createPrivateWindowsFile(native, path, clock),
  "harden-file": (native, { path, clock }) =>
    hardenPrivateWindowsFile(native, path, clock),
};
const kinds: Readonly<Record<string, string>> = {
  "verify-chain": "dir",
  "create-dir": "dir",
  "create-file": "file",
  "harden-file": "file",
};
const base64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

async function respond(
  stdin: NodeJS.ReadableStream,
): Promise<string | undefined> {
  const input = (await text(stdin)).replace(/[\t\n\r ]/g, "");
  if (!base64.test(input)) return undefined;
  const request: unknown = JSON.parse(
    Buffer.from(input, "base64").toString("utf8"),
  );
  if (typeof request !== "object" || request === null) return undefined;
  const { path, kind, operation, end } = request as Record<string, unknown>;
  if (
    typeof path !== "string" ||
    path === "" ||
    (kind !== "dir" && kind !== "file") ||
    typeof operation !== "string" ||
    !Object.hasOwn(operations, operation) ||
    (Object.hasOwn(kinds, operation) && kinds[operation] !== kind) ||
    typeof end !== "number" ||
    !Number.isFinite(end)
  )
    return undefined;
  const run = operations[operation];
  if (run === undefined) return undefined;
  const result = run(await windowsDirectoryCreator(), {
    path,
    kind,
    clock: { end, now: Date.now },
  });
  if (result === true) return "private";
  return result === "private" || result === "published_unverified"
    ? result
    : undefined;
}

export async function runWindowsSecurityHelper(
  stdin: NodeJS.ReadableStream,
  stdout: Pick<NodeJS.WritableStream, "write">,
): Promise<number> {
  try {
    const marker = await respond(stdin);
    if (marker === undefined) return 1;
    stdout.write(marker);
    return 0;
  } catch {
    return 1;
  }
}
