import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from "node:child_process";
import { win32 } from "node:path";

export type FixtureLaunch = (
  file: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;

const sidPattern = /^S-1-(0|[1-9]\d{0,14})((?:-(?:0|[1-9]\d{0,9})){1,15})$/;
const aliases = { BA: "S-1-5-32-544", BU: "S-1-5-32-545", SY: "S-1-5-18" };

function sidBytes(sid: string): Buffer {
  const match = sidPattern.exec(sid);
  if (!match || match[0] !== sid) throw new Error("Invalid fixture SID");
  const subAuthorities = match[2]!.slice(1).split("-").map(Number);
  const bytes = Buffer.alloc(8 + 4 * subAuthorities.length);
  bytes[0] = 1;
  bytes[1] = subAuthorities.length;
  bytes.writeUIntBE(Number(match[1]), 2, 6);
  for (const [index, part] of subAuthorities.entries())
    bytes.writeUInt32LE(part, 8 + index * 4);
  return bytes;
}

export function currentUserSid(launch: FixtureLaunch = spawnSync): Buffer {
  const root = process.env.SystemRoot ?? "C:/Windows";
  if (!/^[a-z]:[\\/]/i.test(root))
    throw new Error("SystemRoot must be absolute");
  const result = launch(
    win32.join(root, "System32", "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    { encoding: "utf8", timeout: 5_000, windowsHide: true },
  );
  if (result.error || result.status !== 0 || result.stderr)
    throw new Error("whoami did not exit cleanly", { cause: result.error });
  const record = /^"(?:[^"\r\n\0]|"")+","(S-[\d-]+)"(?:\r?\n)?$/.exec(
    result.stdout,
  );
  if (!record || record[0] !== result.stdout)
    throw new Error("Invalid whoami CSV");
  return sidBytes(record[1]!);
}

const safeSddl = "O:@G:@D:P(A;OICI;FA;;;@)";
const dotNetExistsTestAttr = Buffer.from(
  "61727478f81000000054004500530054004100540054005200870000",
  "hex",
);
const aceTypes = { A: 0, D: 1, OA: 5, OD: 6, XA: 9, XD: 10 };
const inheritance = ["OI", "CI", "NP", "IO", "ID"];

function guidBytes(guid: string): Buffer {
  if (guid !== "11111111-2222-3333-4444-555555555555")
    throw new Error("Unsupported fixture GUID");
  return Buffer.from("11111111222233334444555555555555", "hex");
}

function ace(
  type: number,
  flags: number,
  mask: number,
  ...fields: Buffer[]
): Buffer {
  const header = Buffer.alloc(8);
  header[0] = type;
  header[1] = flags;
  const payload = Buffer.concat(fields);
  header.writeUInt16LE(header.length + payload.length, 2);
  header.writeUInt32LE(mask, 4);
  return Buffer.concat([header, payload]);
}

export function descriptorBytes(
  user: Buffer,
  sddl = safeSddl,
  inject?: string,
): Buffer {
  const header = /^O:([@A-Z\d-]+)G:([@A-Z\d-]+)D:(P?)(.*)$/.exec(sddl);
  if (!header || header[0] !== sddl)
    throw new Error("Unsupported fixture descriptor");
  const sid = (text: string) =>
    text === "@"
      ? user
      : sidBytes(aliases[text as keyof typeof aliases] ?? text);
  const owner = sid(header[1]!);
  const group = sid(header[2]!);
  const descriptor = Buffer.alloc(20);
  descriptor[0] = 1;
  const daclFlags = 4 | (header[3] ? 0x1000 : 0);
  descriptor.writeUInt16LE(0x8000 | (inject === "absent" ? 0 : daclFlags), 2);
  descriptor.writeUInt32LE(descriptor.length, 4);
  descriptor.writeUInt32LE(descriptor.length + owner.length, 8);
  const fields = [descriptor, owner, group];
  if (inject === "absent" || header[4] === "NO_ACCESS_CONTROL")
    return Buffer.concat(fields);

  const entries: Buffer[] = [];
  if (inject === "custom") entries.push(Buffer.from([32, 0, 4, 0]));
  if (inject === "compound")
    entries.push(ace(4, 0, 64, Buffer.from([1, 0, 0, 0]), owner));
  let revision = 2;
  const pattern =
    /^\((A|D|OA|OD|XA|XD);((?:OI|CI|NP|IO|ID)*);(FA|0x[\da-f]{1,8});([^;()]*);;([^;()]+)(;\(Exists TESTATTR\))?\)/;
  let tail = header[4]!;
  while (tail) {
    const match = pattern.exec(tail);
    if (!match) throw new Error("Unsupported fixture ACE");
    const [whole, kind, flags, mask, object, trustee, condition] = match;
    let type = aceTypes[kind as keyof typeof aceTypes];
    const objectAce = type === 5 || type === 6;
    const callback = type === 9 || type === 10;
    if (callback !== Boolean(condition) || (!objectAce && object))
      throw new Error("Unsupported fixture ACE fields");
    if (objectAce) {
      revision = 4;
      if (!object) type -= 5;
    }
    const extra = [sid(trustee!)];
    if (object) extra.unshift(Buffer.from([1, 0, 0, 0]), guidBytes(object));
    if (callback) extra.push(dotNetExistsTestAttr);
    let bits = 0;
    for (const [bit, flag] of inheritance.entries())
      if (flags!.includes(flag)) bits |= 1 << bit;
    entries.push(
      ace(type, bits, mask === "FA" ? 0x1f01ff : Number(mask), ...extra),
    );
    tail = tail.slice(whole.length);
  }
  const acl = Buffer.alloc(8);
  acl[0] = revision;
  const body = Buffer.concat(entries);
  acl.writeUInt16LE(acl.length + body.length, 2);
  acl.writeUInt16LE(entries.length, 4);
  descriptor.writeUInt32LE(descriptor.length + owner.length + group.length, 16);
  return Buffer.concat([...fields, acl, body]);
}
