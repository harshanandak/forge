import { Buffer } from "node:buffer";
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as path from "node:path";
import { createInterface } from "node:readline";

const [MAX_P, MAX_D, MAX_B, MAX_MS] = [131_072, 65_536, 16_384, 300_000];
const NF = fs.constants.O_NOFOLLOW ?? 0;
const [ID_RE, KINDS] = [
  /^[a-z0-9][a-z0-9-]{0,63}$/,
  ["report", "plan", "decisions"],
];
const HDR = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  Connection: "close",
};
const CSP =
  "default-src 'none'; script-src-attr 'none'; style-src-attr 'none'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TOOLS = JSON.parse(
  `[{"name":"publish_page","description":"Create a versioned artifact page.","inputSchema":{"type":"object","properties":{"title":{"type":"string","minLength":1,"maxLength":200},"kind":{"enum":["report","plan","decisions"]},"data":{"type":"array","maxItems":64,"items":{"oneOf":[{"type":"object","properties":{"type":{"const":"heading"},"text":{"type":"string","minLength":1,"maxLength":200},"level":{"type":"integer","minimum":1,"maximum":3}},"required":["type","text"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"paragraph"},"text":{"type":"string","maxLength":2000}},"required":["type","text"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"list"},"ordered":{"type":"boolean"},"items":{"type":"array","maxItems":64,"items":{"type":"string","maxLength":1000}}},"required":["type","items"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"table"},"headers":{"type":"array","minItems":1,"maxItems":12,"items":{"type":"string","maxLength":200}},"rows":{"type":"array","maxItems":100,"items":{"type":"array","maxItems":12,"items":{"type":"string","maxLength":500}}}},"required":["type","headers","rows"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"link"},"label":{"type":"string","minLength":1,"maxLength":200},"url":{"type":"string","minLength":8,"maxLength":2000,"pattern":"^https?://"}},"required":["type","label","url"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"choice"},"id":{"type":"string","pattern":"^[A-Za-z0-9_-]{1,64}$"},"prompt":{"type":"string","minLength":1,"maxLength":500},"mode":{"enum":["single","multi"]},"options":{"type":"array","minItems":1,"maxItems":24,"items":{"type":"object","properties":{"value":{"type":"string","pattern":"^[A-Za-z0-9_.-]{1,64}$"},"label":{"type":"string","minLength":1,"maxLength":200}},"required":["value","label"],"additionalProperties":false}}},"required":["type","id","prompt","mode","options"],"additionalProperties":false}]}}},"required":["title","kind","data"],"additionalProperties":false}},{"name":"patch_page","description":"Replace page data when baseVersion matches.","inputSchema":{"type":"object","properties":{"pageId":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"baseVersion":{"type":"integer","minimum":1},"data":{"type":"array","maxItems":64,"items":{"oneOf":[{"type":"object","properties":{"type":{"const":"heading"},"text":{"type":"string","minLength":1,"maxLength":200},"level":{"type":"integer","minimum":1,"maximum":3}},"required":["type","text"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"paragraph"},"text":{"type":"string","maxLength":2000}},"required":["type","text"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"list"},"ordered":{"type":"boolean"},"items":{"type":"array","maxItems":64,"items":{"type":"string","maxLength":1000}}},"required":["type","items"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"table"},"headers":{"type":"array","minItems":1,"maxItems":12,"items":{"type":"string","maxLength":200}},"rows":{"type":"array","maxItems":100,"items":{"type":"array","maxItems":12,"items":{"type":"string","maxLength":500}}}},"required":["type","headers","rows"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"link"},"label":{"type":"string","minLength":1,"maxLength":200},"url":{"type":"string","minLength":8,"maxLength":2000,"pattern":"^https?://"}},"required":["type","label","url"],"additionalProperties":false},{"type":"object","properties":{"type":{"const":"choice"},"id":{"type":"string","pattern":"^[A-Za-z0-9_-]{1,64}$"},"prompt":{"type":"string","minLength":1,"maxLength":500},"mode":{"enum":["single","multi"]},"options":{"type":"array","minItems":1,"maxItems":24,"items":{"type":"object","properties":{"value":{"type":"string","pattern":"^[A-Za-z0-9_.-]{1,64}$"},"label":{"type":"string","minLength":1,"maxLength":200}},"required":["value","label"],"additionalProperties":false}}},"required":["type","id","prompt","mode","options"],"additionalProperties":false}]}}},"required":["pageId","baseVersion","data"],"additionalProperties":false}},{"name":"open_page","description":"Serve one page on 127.0.0.1 with a one-time token.","inputSchema":{"type":"object","properties":{"pageId":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"timeoutMs":{"type":"integer","minimum":1000,"maximum":300000}},"required":["pageId"],"additionalProperties":false}},{"name":"answer_page","description":"Store one-time choices for the current page version.","inputSchema":{"type":"object","properties":{"pageId":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},"expectedVersion":{"type":"integer","minimum":1},"choices":{"type":"object","maxProperties":64,"propertyNames":{"type":"string","pattern":"^[A-Za-z0-9_-]{1,64}$"},"additionalProperties":{"oneOf":[{"type":"string","minLength":1,"maxLength":64},{"type":"array","maxItems":24,"uniqueItems":true,"items":{"type":"string","minLength":1,"maxLength":64}}]}}},"required":["pageId","choices"],"additionalProperties":false}},{"name":"revoke_page","description":"Mark a page revoked and clear its data.","inputSchema":{"type":"object","properties":{"pageId":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$"}},"required":["pageId"],"additionalProperties":false}}]`,
);
const JS = `(()=>{const d=JSON.parse(document.getElementById("page-data").textContent),app=document.getElementById("app"),st=document.getElementById("status"),el=(t,x)=>{const n=document.createElement(t);if(x!==undefined)n.textContent=x;return n},hdr=el("header");hdr.append(el("h1",d.title),el("p",d.kind+" \\u00b7 v"+d.version));app.append(hdr);const form=el("form");let hasC=false;for(const b of d.data){if(b.type==="heading")form.append(el("h"+Math.min(3,Math.max(1,b.level||2)),b.text));else if(b.type==="paragraph")form.append(el("p",b.text));else if(b.type==="list"){const l=el(b.ordered?"ol":"ul");for(const x of b.items)l.append(el("li",x));form.append(l)}else if(b.type==="table"){const w=el("div");w.className="tw";const t=el("table"),th=el("thead"),hr=el("tr"),tb=el("tbody");for(const h of b.headers)hr.append(el("th",h));th.append(hr);for(const r of b.rows){const tr=el("tr");for(const c of r)tr.append(el("td",c));tb.append(tr)}t.append(th,tb);w.append(t);form.append(w)}else if(b.type==="link"){const p=el("p");try{const u=new URL(b.url);if(u.protocol!=="http:"&&u.protocol!=="https:")throw 0;const a=el("a",b.label);a.href=u.href;a.rel="noopener noreferrer";a.target="_blank";p.append(a)}catch{p.append(el("span",b.label+" ("+b.url+")"))}form.append(p)}else if(b.type==="choice"){hasC=true;const fs=el("fieldset");fs.append(el("legend",b.prompt));for(const o of b.options){const lb=el("label"),inp=el("input");inp.type=b.mode==="multi"?"checkbox":"radio";inp.name=b.id;inp.value=o.value;lb.append(inp,el("span",o.label));fs.append(lb)}form.append(fs)}}const btn=el("button",hasC?"Submit answer":"Acknowledge");btn.type="submit";form.append(btn);form.addEventListener("submit",async e=>{e.preventDefault();btn.disabled=true;st.textContent="Sending...";const choices={};for(const b of d.data)if(b.type==="choice"){const p=[...form.querySelectorAll("input")].filter(i=>i.name===b.id&&i.checked).map(i=>i.value);if(b.mode==="single"){if(p.length)choices[b.id]=p[0]}else choices[b.id]=p}try{const r=await fetch(d.postPath,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({version:d.version,choices})}),out=await r.json().catch(()=>({}));if(!r.ok){st.textContent=out.error||"Refused ("+r.status+")";btn.disabled=false;return}st.textContent="Recorded for version "+out.version+". You can close this tab."}catch{st.textContent="Could not send answer.";btn.disabled=false}});app.append(form)})();`;
const CSS = `:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--m:#57534e;--b:#d6d3d1;--c:#fff;--a:#1d4ed8}@media(prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#fafaf9;--m:#a8a29e;--b:#44403c;--c:#292524;--a:#60a5fa}}body{margin:0;padding:2rem 1rem;font:16px/1.55 system-ui,sans-serif;background:var(--bg);color:var(--fg)}main{max-width:46rem;margin:0 auto;background:var(--c);border:1px solid var(--b);border-radius:8px;padding:1.5rem}header p{margin:.25rem 0 1.25rem;color:var(--m);font-size:.9rem}fieldset{border:1px solid var(--b);border-radius:6px;margin:1rem 0;padding:.75rem 1rem}label{display:flex;gap:.5rem;align-items:center;padding:.25rem 0;cursor:pointer}.tw{overflow-x:auto;margin:1rem 0}table{border-collapse:collapse;width:100%}th,td{border:1px solid var(--b);padding:.4rem .6rem;text-align:left}a{color:var(--a)}button{margin-top:1rem;padding:.5rem 1rem;border-radius:6px;border:1px solid var(--a);background:var(--a);color:#fff;font:inherit;cursor:pointer}button:disabled{opacity:.6;cursor:default}:focus-visible{outline:2px solid var(--a);outline-offset:2px}#status{margin-top:1rem;min-height:1.5em;color:var(--m)}`;

const obj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
const fail = (t) => ({ isError: true, content: [{ type: "text", text: t }] });
const ok = (s) => ({
  content: [{ type: "text", text: JSON.stringify(s) }],
  structuredContent: s,
});
const iso = () => new Date().toISOString();
const send = (res, c, b) =>
  res
    .writeHead(c, { "Content-Type": "application/json; charset=utf-8", ...HDR })
    .end(JSON.stringify(b));
const say = (res, c, error) => send(res, c, { error });
const eqTok = (a, b) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const esc = (v) =>
  JSON.stringify(v)
    .replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
const safeUrl = (u) => {
  if (typeof u !== "string" || u.length < 8 || u.length > 2000) return false;
  if ([...u].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127))
    return false;
  try {
    return ["http:", "https:"].includes(new URL(u).protocol);
  } catch {
    return false;
  }
};
const getRoot = () => {
  const raw = process.env.ARTIFACT_PAGE_DIR;
  if (!raw || !path.isAbsolute(raw)) throw new Error("Invalid storage dir");
  fs.mkdirSync(raw, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(raw);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("Invalid dir");
  return fs.realpathSync(raw);
};
const fileOf = (r, id) => {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new Error("Bad pageId");
  const f = path.resolve(r, `${id}.json`);
  if (path.dirname(f) !== r) throw new Error("Bad pageId");
  return f;
};
const readP = (r, id) => {
  const f = fileOf(r, id);
  let fd;
  try {
    if (fs.lstatSync(f).isSymbolicLink()) throw new Error("Bad file");
    fd = fs.openSync(f, fs.constants.O_RDONLY | NF);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_P) throw new Error("Page too large");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
};
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
const syncDir = (r) => {
  let d;
  try {
    d = fs.openSync(r, O_RDONLY);
    fs.fsyncSync(d);
  } catch {
    return;
  } finally {
    if (d !== undefined) fs.closeSync(d);
  }
};
const writeP = (r, p) => {
  const f = fileOf(r, p.pageId);
  const buf = Buffer.from(JSON.stringify(p));
  if (buf.byteLength > MAX_P) throw new Error("Page too large");
  const name = `.${p.pageId}.${randomBytes(6).toString("hex")}.tmp`;
  const tmp = path.join(r, name);
  let fd;
  try {
    fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | NF, 0o600);
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, f);
  } catch (e) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  syncDir(r);
};
const activeP = (r, id) => {
  const p = readP(r, id);
  if (!p || p.status === "revoked")
    return { err: p ? "Page is revoked" : "Page not found", code: 410 };
  return p.answer !== null
    ? { err: "Page already answered", code: 409 }
    : { page: p };
};
const badData = (data) => {
  if (!Array.isArray(data) || data.length > 64) return "Invalid data";
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_D) return "Data too large";
  const ids = new Set();
  for (const b of data) {
    if (!obj(b)) return "Invalid block";
    if (b.type === "link" && !safeUrl(b.url))
      return "Only http and https links are allowed";
    if (b.type === "table") {
      const { headers: hs, rows: rs } = b;
      if (!Array.isArray(hs) || !hs.length || !Array.isArray(rs))
        return "Invalid table";
      if (rs.some((x) => !Array.isArray(x) || x.length !== hs.length))
        return "Invalid table row";
    }
    if (b.type === "choice") {
      const os = b.options;
      if (ids.has(b.id) || !Array.isArray(os) || !os.length)
        return "Invalid choice";
      ids.add(b.id);
      if (new Set(os.map((o) => o?.value)).size !== os.length)
        return "Duplicate choice option";
    }
  }
  return null;
};
const saveAns = (r, p, ch) => {
  if (!obj(ch)) return { err: "Choices must be an object" };
  const defs = new Map(
    p.data.filter((b) => b.type === "choice").map((b) => [b.id, b]),
  );
  for (const [k, v] of Object.entries(ch)) {
    const d = defs.get(k);
    if (!d) return { err: `Unknown choice "${k}"` };
    const vs = new Set(d.options.map((o) => o.value));
    const okArr =
      Array.isArray(v) &&
      new Set(v).size === v.length &&
      v.every((x) => vs.has(x));
    if (d.mode === "single" ? !vs.has(v) : !okArr)
      return { err: `Invalid option for "${k}"` };
  }
  const now = iso();
  const answer = { version: p.version, choices: ch, answeredAt: now };
  writeP(r, { ...p, status: "answered", answer, updatedAt: now });
  return { answer };
};
const htmlDoc = (p, postPath, n) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Artifact page</title><style nonce="${n}">${CSS}</style></head><body><main id="app"></main><p id="status" role="status" aria-live="polite"></p><script id="page-data" type="application/json" nonce="${n}">${esc({ title: p.title, kind: p.kind, version: p.version, data: p.data, postPath })}</script><script nonce="${n}">${JS}</script></body></html>`;
async function readBody(req) {
  if (Number(req.headers["content-length"] ?? 0) > MAX_B) throw { code: 413 };
  let total = 0;
  const parts = [];
  for await (const c of req) {
    total += c.byteLength;
    if (total > MAX_B) throw { code: 413 };
    parts.push(c);
  }
  return Buffer.concat(parts).toString("utf8");
}
const sendHtml = (res, html, n) => {
  const csp = `${CSP}; script-src 'nonce-${n}'; style-src 'nonce-${n}'`;
  const h = { "Content-Type": "text/html; charset=utf-8", ...HDR };
  res
    .writeHead(200, {
      ...h,
      "X-Frame-Options": "DENY",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": csp,
    })
    .end(html);
};
const openPage = (root, pageId, ms) => {
  const init = activeP(root, pageId);
  if (init.err) return Promise.resolve(fail(init.err));
  const tok = randomBytes(32).toString("base64url");
  const ver = init.page.version;
  const gp = `/p/${tok}`;
  let host = "";
  let origin = "";
  let settled = false;
  let busy = false;
  let closing = false;
  let conns = 0;
  let t;
  let grace;
  return new Promise((done) => {
    const finish = (o) => (off(), done(ok(o)));
    const stop = (all) => (
      clearTimeout(t),
      clearTimeout(grace),
      all ? srv.closeAllConnections?.() : srv.closeIdleConnections?.(),
      srv.close()
    );
    const off = () => (process.off("SIGTERM", sig), process.off("SIGINT", sig));
    let pendingOut;
    const drainDone = () => {
      if (!closing || !pendingOut) return;
      const out = pendingOut;
      pendingOut = undefined;
      stop(false);
      finish(out);
    };
    const end = (o, all) => {
      if (settled) return;
      settled = true;
      if (all || conns === 0) return (stop(all), finish(o));
      closing = true;
      pendingOut = o;
      clearTimeout(t);
      srv.closeIdleConnections?.();
      grace = setTimeout(() => {
        if (!closing || !pendingOut) return;
        const out = pendingOut;
        pendingOut = undefined;
        stop(true);
        finish(out);
      }, 500);
    };
    const sig = () =>
      (!settled || closing) &&
      ((settled = true), stop(true), process.exit(0));
    const onReq = async (req, res) => {
      if (req.headers.host !== host) return say(res, 421, "Invalid host");
      const m = /^\/p\/([^/]+)(\/answer)?$/.exec((req.url ?? "").split("?")[0]);
      if (!m) return say(res, 404, "Not found");
      if (!eqTok(m[1], tok)) return say(res, 403, "Invalid token");
      if (req.method === "GET" && !m[2]) {
        const cur = activeP(root, pageId);
        if (cur.err) return say(res, 410, cur.err);
        const n = randomBytes(16).toString("base64");
        return sendHtml(res, htmlDoc(cur.page, `${gp}/answer`, n), n);
      }
      if (req.method !== "POST" || m[2] !== "/answer")
        return say(res, 405, "Bad method");
      if (settled || busy) return say(res, 409, "Already answered");
      if (req.headers.origin !== origin) return say(res, 403, "Invalid origin");
      const ct = String(req.headers["content-type"] ?? "").toLowerCase();
      if (!ct.startsWith("application/json"))
        return say(res, 415, "Expected JSON");
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        const c = e?.code === 413 ? 413 : 400;
        return say(res, c, c === 413 ? "Body too large" : "Invalid JSON");
      }
      if (!obj(body) || (body.version !== undefined && body.version !== ver))
        return say(res, 409, "Version mismatch");
      const cur = activeP(root, pageId);
      if (cur.err) return say(res, cur.code, cur.err);
      if (cur.page.version !== ver) return say(res, 409, "Page changed");
      busy = true;
      let sv;
      try {
        sv = saveAns(root, cur.page, body.choices);
      } catch {
        return ((busy = false), say(res, 500, "Storage error"));
      }
      if (sv.err) return ((busy = false), say(res, 422, sv.err));
      const { answer } = sv;
      const url = `${origin}${gp}`;
      res.once("finish", () =>
        end({ pageId, status: "answered", version: ver, url, answer }),
      );
      return send(res, 200, { ok: true, pageId, version: ver, answer });
    };
    const srv = createServer((req, res) =>
      onReq(req, res).catch(() => say(res, 500, "Storage error")),
    );
    srv.on("connection", (sock) => {
      conns++;
      sock.once("close", () => {
        conns--;
        if (closing && conns === 0) drainDone();
      });
    });
    srv.keepAliveTimeout = 1000;
    srv.on(
      "error",
      () => !settled && ((settled = true), off(), done(fail("Server error"))),
    );
    process.once("SIGTERM", sig);
    process.once("SIGINT", sig);
    srv.listen(0, "127.0.0.1", () => {
      host = `127.0.0.1:${srv.address().port}`;
      origin = `http://${host}`;
      const url = `${origin}${gp}`;
      const expiresAt = new Date(Date.now() + ms).toISOString();
      const ev = { event: "artifact_page_open", pageId, url, expiresAt };
      process.stderr.write(`${JSON.stringify(ev)}\n`);
      const exp = {
        pageId,
        status: "expired",
        version: ver,
        url,
        answer: null,
      };
      t = setTimeout(() => end(exp, true), ms);
    });
  });
};
const ops = {
  publish_page(r, a) {
    if (!obj(a) || !a.title || !KINDS.includes(a.kind))
      return fail("Invalid input");
    const bad = badData(a.data);
    if (bad) return fail(bad);
    const pageId = `pg-${randomBytes(12).toString("hex")}`;
    const createdAt = iso();
    const { title, kind, data } = a;
    const out = {
      pageId,
      title,
      kind,
      version: 1,
      status: "active",
      createdAt,
    };
    const extra = { data, answer: null, updatedAt: createdAt, revokedAt: null };
    writeP(r, { schemaVersion: "artifact-page/1", ...out, ...extra });
    return ok(out);
  },
  patch_page(r, a) {
    if (!obj(a) || !Number.isInteger(a.baseVersion) || a.baseVersion < 1)
      return fail("Invalid input");
    const bad = badData(a.data);
    if (bad) return fail(bad);
    const p = readP(r, a.pageId);
    if (!p || p.status === "revoked")
      return fail(p ? "Page is revoked" : "Page not found");
    if (p.version !== a.baseVersion)
      return fail(`Stale baseVersion: expected ${p.version}`);
    const updatedAt = iso();
    const version = p.version + 1;
    writeP(r, { ...p, version, data: a.data, updatedAt });
    return ok({ pageId: p.pageId, version, status: p.status, updatedAt });
  },
  open_page(r, a) {
    const ms = a?.timeoutMs ?? 120_000;
    if (!obj(a) || !Number.isInteger(ms) || ms < 1000 || ms > MAX_MS)
      return fail("Invalid input");
    return openPage(r, a.pageId, ms);
  },
  answer_page(r, a) {
    if (!obj(a)) return fail("Invalid input");
    const cur = activeP(r, a.pageId);
    if (cur.err) return fail(cur.err);
    const { page: p } = cur;
    if (a.expectedVersion !== undefined && p.version !== a.expectedVersion)
      return fail("Version mismatch");
    const s = saveAns(r, p, a.choices);
    const res = {
      pageId: p.pageId,
      version: p.version,
      status: "answered",
      answer: s.answer,
    };
    return s.err ? fail(s.err) : ok(res);
  },
  revoke_page(r, a) {
    const p = readP(r, a?.pageId);
    if (!p) return fail("Page not found");
    const revokedAt = p.status === "revoked" ? p.revokedAt : iso();
    const out = {
      pageId: p.pageId,
      version: p.version,
      status: "revoked",
      revokedAt,
    };
    if (p.status !== "revoked")
      writeP(r, { ...p, ...out, data: [], answer: null, updatedAt: revokedAt });
    return ok(out);
  },
};
const ERR_OK = new Set(["Invalid storage dir", "Invalid dir", "Bad pageId"]);
const handle = async (m, p) => {
  if (m === "initialize")
    return {
      result: {
        protocolVersion: p?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "artifact-page", version: "1.0.0" },
      },
    };
  if (m === "tools/list") return { result: { tools: TOOLS } };
  if (m !== "tools/call")
    return { error: { code: -32601, message: "Unknown method" } };
  if (!Object.hasOwn(ops, p?.name))
    return { error: { code: -32602, message: "Unknown tool" } };
  try {
    return { result: await ops[p.name](getRoot(), p.arguments) };
  } catch (e) {
    return {
      result: fail(ERR_OK.has(e?.message) ? e.message : "Storage error"),
    };
  }
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = { jsonrpc: "2.0", id, ...(await handle(method, params)) };
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}
