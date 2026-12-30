import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";

import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";

const timeout = 30_000;
type Backup = {
  manifest: Record<string, unknown>;
  pin: string;
  pages: { id: string; body: string }[];
};
type Tool = {
  readonly pageRequest: (backup: Backup, page: number) => string;
};
const toolPath = "../../cloud/scripts/v3-backup.mjs";
const tool = () => import(toolPath) as Promise<Tool>;

test(
  "page requests are canonical and byte-identical across node processes",
  async () => {
    const { pageRequest } = await tool();
    const exported: Backup = {
      manifest: { z: 1, head: 0, a: 2 },
      pin: `sha256:${"0".repeat(64)}`,
      pages: [
        { id: "directory:0", body: "[]" },
        { id: "snapshot:0", body: "" },
        { id: "transcript:0", body: "[]" },
      ],
    };
    const zero = pageRequest(exported, 0);
    const one = pageRequest(exported, 1);
    expect(zero).toBe(pageRequest(exported, 0));
    expect(one).toBe(pageRequest(exported, 1));
    expect(zero).toBe(
      '{"body":"[]","id":"directory:0","manifest":{"a":2,"head":0,"z":1},"page":0}',
    );
    expect(one).toBe('{"body":"","id":"snapshot:0","page":1}');
    const href = new URL("../../cloud/scripts/v3-backup.mjs", import.meta.url)
      .href;
    const program = `const tool = await import(${JSON.stringify(href)}); process.stdout.write(tool.pageRequest(${JSON.stringify(exported)}, 0));`;
    const outputs = [0, 1].map(() => {
      const run = spawnSync(
        process.execPath,
        ["--input-type=module", "--eval", program],
        { encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      return run.stdout;
    });
    expect(outputs).toEqual([zero, zero]);
  },
  timeout,
);

const cli = (args: string[]) =>
  spawnSync(
    "node",
    [
      fileURLToPath(
        new URL("../../cloud/scripts/v3-backup.mjs", import.meta.url),
      ),
      ...args,
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
const secret = "Zq7Xw9Kp2Vm4Rt8Yb3Nc5";
const windows = (text: string, size: number) =>
  Array.from({ length: Math.max(0, text.length - size + 1) }, (_, i) =>
    text.slice(i, i + size),
  );

for (const [name, content] of [
  ["an interior newline", Buffer.from(`${secret}\n${secret}`, "utf8")],
  ["a NUL", Buffer.from(`${secret}\0${secret}`, "utf8")],
  ["UTF-16 encoding", Buffer.from(`\ufeff${secret}`, "utf16le")],
  ["a space", Buffer.from(`${secret} ${secret}`, "utf8")],
] as const)
  test(
    `the backup tool never prints a token file with ${name}`,
    () => {
      const dir = mkdtempSync(join(tmpdir(), "v3-backup-"));
      try {
        const tokenFile = join(dir, "token");
        writeFileSync(tokenFile, content);
        const run = cli([
          "export",
          "a",
          join(dir, "out.json"),
          "--url",
          "http://127.0.0.1:1",
          "--token-file",
          tokenFile,
        ]);
        expect(run.status).not.toBe(0);
        expect(run.stderr.trim()).toBe("invalid token file");
        const printed = `${run.stdout}${run.stderr}`.replace(
          /[\0\ufeff\ufffd]/g,
          "",
        );
        for (const part of windows(secret, 6))
          expect(printed).not.toContain(part);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    timeout,
  );

test(
  "the backup tool never prints a well-formed token when the request fails",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "v3-backup-"));
    try {
      const tokenFile = join(dir, "token");
      writeFileSync(tokenFile, `${secret}\n`);
      const run = cli([
        "export",
        "a",
        join(dir, "out.json"),
        "--url",
        "http://127.0.0.1:1",
        "--token-file",
        tokenFile,
      ]);
      expect(run.status).not.toBe(0);
      expect(run.stderr.trim()).toBe("request failed");
      expect(`${run.stdout}${run.stderr}`).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout,
);

const pages = ["directory:0", "snapshot:0", "transcript:0"].map(
  (id, index) => ({ id, body: index === 1 ? "é".repeat(100_000) : "[]" }),
);
const manifest = {
  pages: pages.map(({ id, body }) => ({
    id,
    bytes: Buffer.byteLength(body),
    hash: digestBytes(body),
  })),
};
const pin = digestBytes(canonicalJson(manifest));
const header = {
  type: "manifest",
  format: "forge-cloud-export-stream/1",
  manifest,
  pin,
  pageCount: pages.length,
};
const frames = pages.map((page, index) => ({ type: "page", index, ...page }));
const done = { type: "done", pin, pageCount: pages.length };
const stream = (items: unknown[] = frames, end: unknown = done) =>
  [header, ...items, end].map((item) => JSON.stringify(item)).join("\n") + "\n";

const fixture = String.raw`
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const {next,pin,failure,legacy} = JSON.parse(fs.readFileSync("settings","utf8"));
const read = fs.readFileSync;
const write = fs.writeFileSync;
fs.readFileSync = (path,...args)=>{
  if (!legacy && path==="backup") throw new Error("whole backup read");
  return read(path,...args);
};
fs.writeFileSync = (path,...args)=>{
  if (failure==="write" && typeof path==="number") throw new Error("disk full");
  return write(path,...args);
};
syncBuiltinESMExports();
let staged = next;
globalThis.fetch = async (url,init)=>{
  const route = url.pathname.split("/").at(-1);
  const auth = init.headers.get("authorization");
  if(auth!=="Bearer "+read("token","utf8")) throw new Error("authorization");
  if(failure==="transport") throw new Error(auth);
  if(failure==="echo") return Response.json({ok:false,error:{message:auth}});
  if(failure==="refuse") return Response.json({ok:false,error:{message:"checkpoint required"}},{status:409});
  if(route==="export" && init.method==="POST" && init.headers.get("accept")==="application/x-ndjson"){
    const bytes = read("wire");
    let offset = 0;
    return new Response(new ReadableStream({pull(controller){
      if(failure==="reset" && offset>0) return controller.error(new TypeError("terminated "+auth+" "+url.origin));
      if(failure==="reset-first") return controller.error(new TypeError("terminated "+auth+" "+url.origin));
      if(offset>=bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset,offset+4093));
      offset+=4093;
    }}));
  }
  if(route==="export" && init.method==="POST" && failure==="reset"){
    return new Response(new ReadableStream({pull(controller){
      return controller.error(new TypeError("terminated "+auth+" "+url.origin));
    }}));
  }
  if(route==="status" && init.method==="GET"){
    if(failure==="reset") return new Response(new ReadableStream({pull(controller){
      return controller.error(new TypeError("terminated "+auth+" "+url.origin));
    }}));
    const initialized = staged===3;
    return Response.json({ok:true,value:{initialized,stopped:true,v3:{activated:initialized},restore:{pin,next:staged}}});
  }
  if(route==="restore" && init.method==="POST" && init.headers.get("x-forge-manifest-digest")===pin){
    const body = JSON.parse(init.body);
    if(body.page!==staged) throw new Error("out of order");
    fs.appendFileSync("sent",init.body+"\n");
    staged++;
    return Response.json({ok:true,value:{}});
  }
  throw new Error("unexpected request");
};
`;

function withFixture(
  work: (
    run: (
      command: string,
      wire: string,
      next?: number,
      failure?: string,
      legacy?: boolean,
      streaming?: boolean,
    ) => ReturnType<typeof cli>,
    dir: string,
  ) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "v3-stream-"));
  try {
    writeFileSync(join(dir, "token"), secret);
    writeFileSync(join(dir, "fixture.mjs"), fixture);
    work(
      (
        command,
        wire,
        next = 0,
        failure = "",
        legacy = false,
        streaming = true,
      ) => {
        writeFileSync(
          join(dir, "settings"),
          JSON.stringify({ pin, next, failure, legacy }),
        );
        writeFileSync(
          join(dir, command === "export" ? "wire" : "backup"),
          wire,
        );
        return spawnSync(
          "node",
          [
            "--import",
            "./fixture.mjs",
            fileURLToPath(new URL(toolPath, import.meta.url)),
            command,
            "project",
            "backup",
            ...(command === "export" && streaming ? ["--stream"] : []),
            "--url",
            "http://127.0.0.1:1",
            "--token-file",
            "token",
          ],
          { cwd: dir, encoding: "utf8", timeout: 20_000, windowsHide: true },
        );
      },
      dir,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test(
  "streaming export writes a verified NDJSON backup line-by-line and refuses hash or count mismatch without leaving a partial file",
  () => {
    withFixture((run, dir) => {
      const wire = stream();
      for (const broken of [
        wire.replace('"body":"[]"', '"body":"{}"'),
        wire.replace('"body":"[]"', '"body":"short"'),
        wire.replace('"index":0', '"index":1'),
        wire.replace('"index":0,"id":"directory:0"', '"index":0,"id":"wrong"'),
        wire.replace('"pageCount":3', '"pageCount":4'),
        stream(frames, { ...done, pageCount: 4 }),
        stream(frames, { ...done, pin: "wrong" }),
        wire.slice(0, wire.lastIndexOf('{"type":"done"')),
        wire + "{}\n",
        JSON.stringify(header) + "\n" + "x".repeat(2 * 1024 * 1024 + 1),
      ]) {
        expect(run("export", broken).status).toBe(1);
        expect(readdirSync(dir).sort()).toEqual([
          "fixture.mjs",
          "settings",
          "token",
          "wire",
        ]);
      }
      expect(run("export", wire).status).toBe(0);
      const file = join(dir, "backup");
      expect(readFileSync(file, "utf8")).toBe(wire);
      if (process.platform !== "win32")
        expect(statSync(file).mode & 0o777).toBe(0o600);
      writeFileSync(file, "keep");
      expect(run("export", wire).status).toBe(1);
      expect(readFileSync(file, "utf8")).toBe("keep");
      expect(readdirSync(dir).sort()).toEqual([
        "backup",
        "fixture.mjs",
        "settings",
        "token",
        "wire",
      ]);
    });
  },
  timeout,
);

function sent(dir: string) {
  return readFileSync(join(dir, "sent"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}
const requests = pages.map((item, page) => ({
  ...item,
  page,
  ...(page === 0 ? { manifest } : {}),
}));
test(
  "streaming upload restores an NDJSON backup page-by-page and resumes from status.restore.next without loading the full file",
  () => {
    for (const next of [0, 1, 2])
      withFixture((run, dir) => {
        expect(run("upload", stream(), next).status).toBe(0);
        expect(sent(dir)).toEqual(requests.slice(next));
      });
    withFixture((run, dir) => {
      expect(
        run("upload", stream(frames, { ...done, pageCount: 4 })).status,
      ).toBe(1);
      expect(sent(dir)).toEqual(requests.slice(0, 2));
    });
  },
  timeout,
);

test(
  "streaming export and upload never print the bearer token on transport, parse, or hash failures",
  () => {
    for (const command of ["export", "upload"])
      withFixture((run) => {
        for (const [wire, failure] of [
          [stream(), "transport"],
          [stream(), "echo"],
          [stream().replace('"body":"[]"', '"body":"{}"'), ""],
          [JSON.stringify(header) + "\n" + secret, ""],
          [stream().replace('"body":"[]"', '"body":"' + secret + '"'), ""],
        ] as const) {
          const result = run(command, wire, 0, failure);
          expect(result.status).toBe(1);
          expect(result.stdout + result.stderr).not.toContain(secret);
        }
      });
  },
  timeout,
);

test(
  "legacy JSON backups still upload cleanly without regression",
  () => {
    withFixture((run, dir) => {
      expect(
        run("upload", JSON.stringify({ manifest, pin, pages }), 0, "", true)
          .status,
      ).toBe(0);
      expect(sent(dir)).toEqual(requests);
    });
  },
  timeout,
);

test(
  "streaming export refuses a socket cut mid-transfer and leaves no file behind",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "v3-stream-cut-"));
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, `${secret}\n`);
    const server = createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "application/x-ndjson",
        connection: "close",
      });
      response.write(
        `${JSON.stringify(header)}\n${JSON.stringify(frames[0])}\n`,
        () => {
          response.destroy();
        },
      );
    });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("missing server port");
      const result = await new Promise<{
        status: number | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        const child = spawn(
          "node",
          [
            fileURLToPath(new URL(toolPath, import.meta.url)),
            "export",
            "project",
            join(dir, "backup"),
            "--stream",
            "--url",
            `http://127.0.0.1:${address.port}`,
            "--token-file",
            tokenFile,
          ],
          { windowsHide: true },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (status) => {
          resolve({ status, stdout, stderr });
        });
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("invalid backup stream");
      expect(result.stdout + result.stderr).not.toContain(secret);
      expect(readdirSync(dir).sort()).toEqual(["token"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout,
);

test(
  "streaming export gives invalid backup stream for both a clean short body and a forced reset without leaking secrets or addresses",
  () => {
    withFixture((run, dir) => {
      const wire = stream();
      const short = wire.slice(0, wire.lastIndexOf('{"type":"done"'));
      for (const [body, failure] of [
        [short, ""],
        [wire, "reset"],
        [wire, "reset-first"],
      ] as const) {
        const result = run("export", body, 0, failure);
        expect(result.status).toBe(1);
        expect(result.stderr.trim()).toBe("invalid backup stream");
        expect(result.stdout + result.stderr).not.toContain(secret);
        expect(result.stdout + result.stderr).not.toContain("127.0.0.1");
        expect(result.stdout + result.stderr).not.toContain("terminated");
        expect(readdirSync(dir).sort()).toEqual([
          "fixture.mjs",
          "settings",
          "token",
          "wire",
        ]);
      }
    });
  },
  timeout,
);

test(
  "streaming export keeps write and server refusal messages, and non-streaming export and upload catch body resets",
  () => {
    withFixture((run, dir) => {
      const wire = stream();
      const writeFail = run("export", wire, 0, "write");
      expect(writeFail.status).toBe(1);
      expect(writeFail.stderr.trim()).toBe("disk full");
      expect(readdirSync(dir).sort()).toEqual([
        "fixture.mjs",
        "settings",
        "token",
        "wire",
      ]);

      const streamRefuse = run("export", wire, 0, "refuse");
      expect(streamRefuse.status).toBe(1);
      expect(streamRefuse.stderr.trim()).toBe("request failed");

      const jsonRefuse = run("export", wire, 0, "refuse", false, false);
      expect(jsonRefuse.status).toBe(1);
      expect(jsonRefuse.stderr.trim()).toBe("checkpoint required");

      const jsonReset = run("export", wire, 0, "reset", false, false);
      expect(jsonReset.status).toBe(1);
      expect(jsonReset.stderr.trim()).toBe("request failed");
      expect(jsonReset.stdout + jsonReset.stderr).not.toContain("terminated");
      expect(jsonReset.stdout + jsonReset.stderr).not.toContain(secret);
      expect(jsonReset.stdout + jsonReset.stderr).not.toContain("127.0.0.1");
    });

    withFixture((run) => {
      const uploadReset = run("upload", stream(), 0, "reset");
      expect(uploadReset.status).toBe(1);
      expect(uploadReset.stderr.trim()).toBe("request failed");
      expect(uploadReset.stdout + uploadReset.stderr).not.toContain(
        "terminated",
      );
      expect(uploadReset.stdout + uploadReset.stderr).not.toContain(secret);
      expect(uploadReset.stdout + uploadReset.stderr).not.toContain(
        "127.0.0.1",
      );
    });
  },
  timeout,
);
