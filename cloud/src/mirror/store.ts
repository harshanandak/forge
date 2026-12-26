import { mirrorDigest } from "../../../src/mirror-digest.ts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalJson, isObject } from "../../../src/core/config/pointer.ts";
import type { DurableStorage } from "../store.ts";

export type Storage = Pick<DurableStorage, "sql" | "transactionSync">;
type Pin = { name: string; source: string; issuer: string; subject: string };
const MAX_BYTES = 1048576,
  MAX_ROWS = 100,
  MAX_RECORDS = 20000,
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

const sums = mirrorDigest(hash);
function schema({ sql }: Storage) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS live(collection TEXT,key TEXT,body TEXT,digest TEXT,revision INTEGER,PRIMARY KEY(collection,key))",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS state(singleton INTEGER PRIMARY KEY,generation INTEGER,digest TEXT,count INTEGER,observed INTEGER,published INTEGER,heldBack INTEGER,excluded INTEGER,upload TEXT,deleted INTEGER)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY,generation TEXT,epoch INTEGER,count INTEGER,digest TEXT,observed INTEGER,started INTEGER,state TEXT,received INTEGER,manifest TEXT,receipt TEXT)",
  );
  if (
    !sql
      .exec("PRAGMA table_info(uploads)")
      .toArray()
      .some((r) => r.name === "manifest")
  ) {
    sql.exec("ALTER TABLE uploads ADD COLUMN manifest TEXT");
    sql.exec("ALTER TABLE uploads ADD COLUMN receipt TEXT");
    sql.exec("UPDATE uploads SET state='discard'");
  }
  sql.exec(
    "CREATE TABLE IF NOT EXISTS records(generation TEXT,collection TEXT,key TEXT,body TEXT,digest TEXT,revision INTEGER,PRIMARY KEY(generation,collection,key))",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS chunks(upload TEXT,idx INTEGER,digest TEXT,PRIMARY KEY(upload,idx))",
  );
  sql.exec("CREATE INDEX IF NOT EXISTS upload_state ON uploads(state)");
}
const empty = sums.inventory([]);
function erase({ sql }: Storage, generation: number) {
  sql.exec("DELETE FROM publisher");
  sql.exec(
    "INSERT OR REPLACE INTO state VALUES(1,?,?,0,0,0,0,0,NULL,?)",
    generation,
    empty,
    Date.now(),
  );
  let pending = false;
  for (const table of ["live", "records", "chunks", "uploads"]) {
    sql.exec(
      "DELETE FROM " +
        table +
        " WHERE rowid IN (SELECT rowid FROM " +
        table +
        " LIMIT 500)",
    );
    if (sql.exec("SELECT 1 FROM " + table + " LIMIT 1").toArray().length)
      pending = true;
  }
  return Response.json({ pending });
}
export function publisher(storage: Storage, pin: Pin, command: unknown) {
  if (!isObject(command)) return bad();
  const { action, expires } = command;
  return storage.transactionSync(() => {
    if (
      action !== "delete" &&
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
    schema(storage);
    const current = sql.exec("SELECT * FROM state").toArray()[0];
    const generation = Number(current?.generation ?? 0);
    if (action === "delete") return erase(storage, generation);
    if (current?.deleted) {
      if (
        action !== "create" ||
        sql
          .exec(
            "SELECT 1 FROM live UNION ALL SELECT 1 FROM records UNION ALL SELECT 1 FROM chunks UNION ALL SELECT 1 FROM uploads LIMIT 1",
          )
          .toArray().length
      )
        return bad();
      sql.exec("UPDATE state SET generation=generation+1,deleted=NULL");
    }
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
  const run = (q: string, ...args: (string | number | null)[]) =>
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
      if (action === "begin") schema(storage);
      const current = run("SELECT * FROM state");
      const generation = Number(current?.generation ?? 0);
      const stale = () =>
        Response.json({ reason: "stale_base", generation }, { status: 409 });
      const { base, changes, heldBack, excluded } = data;
      if (action === "commit" && typeof upload === "string") {
        const row = run(
          "SELECT * FROM uploads WHERE id=? AND epoch=?",
          upload,
          epoch,
        );
        if (!row || row.state === "discard")
          return Response.json({ reason: "unknown_upload" }, { status: 409 });
        if (typeof row.receipt === "string")
          return Response.json(JSON.parse(row.receipt));
        if (
          row.state !== "open" ||
          Number(row.started) <= Date.now() - TTL ||
          row.received !== row.count
        )
          return bad();
        const manifest = JSON.parse(String(row.manifest)) as {
          base: number;
          count: number;
          heldBack: number;
          excluded: number;
        };
        if (manifest.base !== generation) return stale();
        let digest =
          typeof current?.digest === "string" ? current.digest : empty;
        let count = Number(current?.count ?? 0);
        if (row.count) {
          run(
            "DELETE FROM live WHERE (collection,key) IN (SELECT collection,key FROM records WHERE generation=? AND body IS NULL)",
            upload,
          );
          run(
            "INSERT INTO live SELECT collection,key,body,digest,revision FROM records WHERE generation=? AND body IS NOT NULL ON CONFLICT(collection,key) DO UPDATE SET body=excluded.body,digest=excluded.digest,revision=excluded.revision",
            upload,
          );
          run(
            "DELETE FROM records WHERE generation<>? AND (collection,key) IN (SELECT collection,key FROM records WHERE generation=?)",
            upload,
            upload,
          );
          const rows = sql
            .exec("SELECT collection,key,revision,digest FROM live")
            .toArray();
          digest = sums.inventory(rows);
          count = rows.length;
        }
        if (digest !== row.digest || count !== manifest.count) throw Error();
        const next = generation + Number(digest !== (current?.digest ?? empty));
        const published = Date.now();
        const receipt = {
          upload,
          generation: next,
          digest,
          count,
          observed: Number(row.observed),
          published,
        };
        if (!row.count && current)
          run(
            "UPDATE state SET observed=?,published=?,heldBack=?,excluded=? WHERE singleton=1",
            receipt.observed,
            published,
            manifest.heldBack,
            manifest.excluded,
          );
        else
          run(
            "INSERT INTO state VALUES(1,?,?,?,?,?,?,?,?,NULL) ON CONFLICT(singleton) DO UPDATE SET generation=excluded.generation,digest=excluded.digest,count=excluded.count,observed=excluded.observed,published=excluded.published,heldBack=excluded.heldBack,excluded=excluded.excluded,upload=excluded.upload",
            next,
            digest,
            count,
            receipt.observed,
            published,
            manifest.heldBack,
            manifest.excluded,
            upload,
          );
        run(
          "UPDATE uploads SET receipt=?,state=? WHERE id=?",
          JSON.stringify(receipt),
          row.count ? "done" : "archived",
          upload,
        );
        const expired = sql
          .exec(
            "SELECT rowid,state FROM uploads WHERE receipt IS NOT NULL ORDER BY rowid DESC LIMIT 100 OFFSET 20",
          )
          .toArray();
        for (const old of expired)
          run(
            old.state === "archived"
              ? "DELETE FROM uploads WHERE rowid=?"
              : "UPDATE uploads SET receipt=NULL,state='discard' WHERE rowid=?",
            Number(old.rowid),
          );
        return Response.json(receipt);
      }
      const begin = action === "begin";
      if (
        begin &&
        (!natural(base) ||
          !natural(changes) ||
          changes > MAX_RECORDS ||
          !natural(heldBack) ||
          !natural(excluded) ||
          !natural(count) ||
          count > MAX_RECORDS ||
          !natural(observed) ||
          typeof digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(digest))
      )
        return bad();
      if (begin && base !== generation) return stale();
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

      const dead = run(
        "SELECT * FROM uploads WHERE state IN ('discard','done') LIMIT 1",
      );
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
          (dead.receipt
            ? "UPDATE uploads SET state='archived'"
            : "DELETE FROM uploads") +
            " WHERE id=? AND NOT EXISTS(SELECT 1 FROM records WHERE generation=uploads.generation) AND NOT EXISTS(SELECT 1 FROM chunks WHERE upload=id)",
          String(dead.id),
        );
      }
      if (begin) {
        const id = crypto.randomUUID();
        run(
          "INSERT INTO uploads VALUES(?,?,?,?,?,?,?,'open',0,?,NULL)",
          id,
          id,
          epoch,
          Number(changes),
          String(digest),
          Number(observed),
          Date.now(),
          JSON.stringify({ base, count, heldBack, excluded }),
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
          Object.keys(item).sort().join() !==
            (item.deleted === true
              ? "collection,deleted,key,revision"
              : "body,collection,key,revision")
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
        const json = item.deleted === true ? null : canonicalJson(body);
        run(
          "INSERT INTO records VALUES(?,?,?,?,?,?)",
          upload,
          collection,
          key,
          json,
          json === null ? null : sums.record(body),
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
