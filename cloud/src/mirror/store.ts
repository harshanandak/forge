import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalJson, isObject } from "../../../src/core/config/pointer.ts";
import type { DurableStorage } from "../store.ts";

export type Storage = Pick<DurableStorage, "sql" | "transactionSync">;
type Pin = { name: string; source: string; issuer: string; subject: string };
const MAX_BYTES = 1048576,
  MAX_ROWS = 100,
  TTL = 3600000;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const bad = () => new Response(null, { status: 400 });
const denied = () => new Response("publisher not configured", { status: 403 });
const ok = () => Response.json({});
const natural = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const matchesPin = (row: Record<string, unknown> | undefined, pin: Pin) =>
  row?.name === pin.name &&
  row.source === pin.source &&
  row.issuer === pin.issuer &&
  row.subject === pin.subject;

export function publisher(storage: Storage, pin: Pin, command: unknown) {
  if (!isObject(command)) return bad();
  const { action, expires } = command;
  return storage.transactionSync(() => {
    if (
      action !== "revoke" &&
      ((action !== "replace" && action !== "create") ||
        !natural(expires) ||
        expires <= Date.now())
    )
      return bad();
    const sql = storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS publisher(singleton INTEGER PRIMARY KEY,name TEXT,source TEXT,issuer TEXT,subject TEXT,hash TEXT,expires INTEGER,epoch INTEGER)",
    );
    const active = sql
      .exec("SELECT * FROM publisher WHERE singleton=1")
      .toArray()[0];
    if (
      action === "create" &&
      matchesPin(active, pin) &&
      typeof active?.hash === "string" &&
      Number(active.expires) > Date.now()
    )
      return bad();
    const token = action !== "revoke" ? randomBytes(32).toString("hex") : null;
    sql.exec(
      "INSERT INTO publisher VALUES(1,?,?,?,?,?,?,1) ON CONFLICT(singleton) DO UPDATE SET name=excluded.name,source=excluded.source,issuer=excluded.issuer,subject=excluded.subject,hash=excluded.hash,expires=excluded.expires,epoch=epoch+1",
      pin.name,
      pin.source,
      pin.issuer,
      pin.subject,
      token ? hash(token) : null,
      token ? Number(expires) : 0,
    );
    return Response.json(
      { token },
      { headers: { "cache-control": "no-store" } },
    );
  });
}
function family(key: string) {
  return /^forge\/(?:work\/(?:(issue):work-\d+|(comment|link):work-\d+:[1-9]\d*|(lease)\/issue:work-[1-9]\d*)|memory\/(note|decision)\/\d{9,})$/
    .exec(key)
    ?.slice(1)
    .find(Boolean);
}
export async function stage(storage: Storage, pin: Pin, request: Request) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token || request.headers.get("x-mirror-source") !== pin.source)
    return denied();
  const sql = storage.sql;
  const run = (q: string, ...args: (string | number)[]) =>
    sql.exec(q, ...args).toArray()[0];
  function authorize() {
    const row = run("SELECT * FROM publisher WHERE singleton=1");
    if (
      matchesPin(row, pin) &&
      typeof row?.hash === "string" &&
      Number(row.expires) > Date.now() &&
      timingSafeEqual(Buffer.from(row.hash), Buffer.from(hash(token!)))
    )
      return Number(row.epoch);
    return 0;
  }
  try {
    if (!authorize()) return denied();
  } catch {
    return denied();
  }
  const reader = request.body?.getReader();
  if (!reader) return bad();
  const bytes = new Uint8Array(MAX_BYTES);
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    const value: unknown = part.value;
    if (!(value instanceof Uint8Array)) return bad();
    if (size + value.length > MAX_BYTES) {
      await reader.cancel();
      return bad();
    }
    bytes.set(value, size);
    size += value.length;
  }
  const data: unknown = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes.subarray(0, size)),
  );
  if (!isObject(data) || JSON.stringify(data).includes(token)) return bad();
  const { action, count, digest, observed, upload, index, records } = data;
  try {
    return storage.transactionSync(() => {
      const epoch = authorize();
      if (!epoch) return denied();
      run(
        "CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY,generation TEXT,epoch INTEGER,count INTEGER,digest TEXT,observed INTEGER,started INTEGER,state TEXT,received INTEGER)",
      );
      run(
        "CREATE TABLE IF NOT EXISTS records(generation TEXT,collection TEXT,key TEXT,body TEXT,digest TEXT,revision INTEGER,PRIMARY KEY(generation,collection,key))",
      );
      run(
        "CREATE TABLE IF NOT EXISTS chunks(upload TEXT,idx INTEGER,digest TEXT,PRIMARY KEY(upload,idx))",
      );
      run("CREATE INDEX IF NOT EXISTS upload_state ON uploads(state)");
      const begin = action === "begin";
      if (
        begin &&
        (!natural(count) ||
          !natural(observed) ||
          typeof digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(digest))
      )
        return bad();
      const abandoned =
        action === "abandon" &&
        typeof upload === "string" &&
        run(
          "SELECT id FROM uploads WHERE id=? AND epoch=? AND state='open' AND started>?",
          upload,
          epoch,
          Date.now() - TTL,
        );
      run(
        "UPDATE uploads SET state='discard' WHERE state='open' AND (epoch<>? OR started<=? OR ? OR (id=? AND ?))",
        epoch,
        Date.now() - TTL,
        +begin,
        String(upload),
        +(action === "abandon" && typeof upload === "string"),
      );

      const dead = run("SELECT * FROM uploads WHERE state='discard' LIMIT 1");
      if (dead) {
        run(
          "DELETE FROM records WHERE rowid IN (SELECT rowid FROM records WHERE generation=? LIMIT 100)",
          String(dead.generation),
        );
        run(
          "DELETE FROM chunks WHERE rowid IN (SELECT rowid FROM chunks WHERE upload=? LIMIT 100)",
          String(dead.id),
        );
        run(
          "DELETE FROM uploads WHERE id=? AND NOT EXISTS(SELECT 1 FROM records WHERE generation=uploads.generation) AND NOT EXISTS(SELECT 1 FROM chunks WHERE upload=id)",
          String(dead.id),
        );
      }
      if (begin) {
        const id = crypto.randomUUID();
        run(
          "INSERT INTO uploads VALUES(?,?,?,?,?,?,?,'open',0)",
          id,
          id,
          epoch,
          Number(count),
          String(digest),
          Number(observed),
          Date.now(),
        );
        return Response.json({ upload: id });
      }
      if (action === "abandon") return abandoned ? ok() : bad();
      if (
        action !== "chunk" ||
        typeof upload !== "string" ||
        !natural(index) ||
        !Array.isArray(records) ||
        !records.length ||
        records.length > MAX_ROWS
      )
        return bad();
      const row = run(
        "SELECT * FROM uploads WHERE id=? AND state='open'",
        upload,
      );
      if (!row || index >= Number(row.count)) return bad();
      const sum = hash(canonicalJson(records));
      const prev = run(
        "SELECT digest FROM chunks WHERE upload=? AND idx=?",
        upload,
        index,
      );
      if (prev) return prev.digest === sum ? ok() : bad();
      if (Number(row.received) + records.length > Number(row.count))
        return bad();
      for (const item of records as unknown[]) {
        if (
          !isObject(item) ||
          Object.keys(item).length !== 4 ||
          Object.keys(item).sort().join() !== "body,collection,key,revision"
        )
          throw Error();
        const { key, collection, revision, body } = item;
        if (
          typeof key !== "string" ||
          typeof collection !== "string" ||
          family(key) !== collection ||
          !natural(revision)
        )
          throw Error();
        const json = canonicalJson(body);
        run(
          "INSERT INTO records VALUES(?,?,?,?,?,?)",
          upload,
          collection,
          key,
          json,
          hash(json),
          revision,
        );
      }
      run("INSERT INTO chunks VALUES(?,?,?)", upload, index, sum);
      run(
        "UPDATE uploads SET received=received+? WHERE id=?",
        records.length,
        upload,
      );
      return ok();
    });
  } catch {
    return bad();
  }
}
