import {
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";

function sequence(...fields: Buffer[]) {
  const body = Buffer.concat(fields);
  const n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [48, n] : [48, 129, n]), body]);
}
export function meshCertificate(): { cert: string; key: string | Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const algorithm = Buffer.from("300506032b6570", "hex");
  const name = Buffer.from("300f310d300b06035504030c046d657368", "hex");
  const validity = sequence(
    Buffer.from("\x17\x0d000101000000Z"),
    Buffer.from("\x18\x0f99991231235959Z"),
  );
  const serial = randomBytes(16);
  serial[0] = serial.readUInt8() & 127 || 1;
  const body = sequence(
    Buffer.from([2, 16]),
    serial,
    algorithm,
    name,
    validity,
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const der = sequence(
    body,
    algorithm,
    Buffer.from([3, 65, 0]),
    sign(null, body, privateKey),
  );
  return {
    cert: new X509Certificate(der).toString(),
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}
