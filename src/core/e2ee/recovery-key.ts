import { Buffer } from "node:buffer";
import { ForgeFailure } from "../../contract/failure.ts";
import { digestBytes } from "../config/pointer.ts";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PREFIX = "FRG1";
const KEY_BYTES = 32;
const CHECK_BYTES = 3;
const GROUP = 4;
const CHECK_CONTEXT = "forge/e2ee/v1/recovery-key-check";

const invalid = () =>
  new ForgeFailure({
    code: "RECOVERY_KEY_INVALID",
    message: "The Recovery Key is mistyped or incomplete",
    retry: "never",
  });

const checkOf = (key: Uint8Array) =>
  Buffer.from(
    digestBytes(Buffer.concat([Buffer.from(CHECK_CONTEXT), key])).slice(
      "sha256:".length,
      "sha256:".length + CHECK_BYTES * 2,
    ),
    "hex",
  );

export const createRecoveryKey = (): Uint8Array =>
  crypto.getRandomValues(new Uint8Array(KEY_BYTES));

export function formatRecoveryKey(key: Uint8Array): string {
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES) throw invalid();
  const bytes = Buffer.concat([key, checkOf(key)]);
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  let symbols = "";
  for (let at = 0; at < bits.length; at += 5)
    symbols += ALPHABET[Number.parseInt(bits.slice(at, at + 5), 2)];
  const groups = symbols.match(new RegExp(`.{1,${GROUP}}`, "g")) ?? [];
  return [PREFIX, ...groups].join("-");
}

export function parseRecoveryKey(text: string): Uint8Array {
  const normalized = text
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (!normalized.startsWith(PREFIX)) throw invalid();
  const symbols = normalized.slice(PREFIX.length);
  if (symbols.length * 5 !== (KEY_BYTES + CHECK_BYTES) * 8) throw invalid();
  let bits = "";
  for (const symbol of symbols) {
    const value = ALPHABET.indexOf(symbol);
    if (value < 0) throw invalid();
    bits += value.toString(2).padStart(5, "0");
  }
  const bytes = Uint8Array.from(bits.match(/.{8}/g) ?? [], (byte) =>
    Number.parseInt(byte, 2),
  );
  const key = bytes.slice(0, KEY_BYTES);
  if (!checkOf(key).equals(bytes.subarray(KEY_BYTES))) throw invalid();
  return key;
}
