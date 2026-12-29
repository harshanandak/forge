import { spawn } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { basename, join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

const COMMIT = "a".repeat(40);
const LARGE = 16 * 1024 * 1024;
const COPY_MS = 1500;
const INTERRUPTED_ATTEMPT = 2;
const device = process.env.FORGE_DEVICE_ROOT;
const fault = process.env.FAKE_FAULT ?? "";
const desk = join(import.meta.dirname, "desk");
const store = (root) => join(root, "artifact-store-1");
const read = (path) =>
  fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : [];
const write = (path, value) => {
  fs.writeFileSync(`${path}.new`, JSON.stringify(value));
  fs.renameSync(`${path}.new`, path);
};
const rows = (root) => join(root, "rows.json");
const offers = join(desk, "offers");
const offerPath = (id) => join(offers, id);
const digestOf = (bytes) => `sha256:${hash("sha256", bytes)}`;
const reply = (ok, body) => {
  process.stdout.write(JSON.stringify({ ok, ...body }));
  process.exitCode = ok ? 0 : 6;
};
const refuse = (code, message = "") => {
  throw Object.assign(new Error(message), { code });
};
const find = (root, id) =>
  read(rows(root)).find((row) => row.id === id) ?? refuse("NOT_FOUND");

function keep(name, bytes) {
  const id = `art-${hash("sha256", name + device).slice(0, 12)}`;
  fs.mkdirSync(store(device), { recursive: true });
  fs.writeFileSync(join(store(device), id), bytes);
  const row = { id, name, digest: digestOf(bytes), createdAt: "" };
  write(rows(device), [...read(rows(device)), row]);
  return { artifact: row, created: true };
}

const polls = join(device, "polls.json");
const example = "external-hello/server.mjs";
const source = () => digestOf(fs.readFileSync(example));
const admitted = "admitted.json";
const granted = "granted.json";
const operations = {
  "block.add": () => ({ blockId: "org.example/greeter", digest: source() }),
  "block.check": () => ({ digest: source() }),
  "block.admit": ({ digest }) => {
    if (!process.stdin.isTTY || !process.stderr.isTTY)
      refuse("APPROVAL_REQUIRED");
    if (fault === "declined") refuse("APPROVAL_REQUIRED");
    if (fault === "admit-fails" || digest !== source()) refuse("INPUT_INVALID");
    write(admitted, digest);
    return {};
  },
  "config.grant": ({ digest, effects }) => {
    if (
      fault === "grant-declined" ||
      !process.stdin.isTTY ||
      !process.stderr.isTTY ||
      digest !== read(admitted) ||
      effects.join() !== "external:process,environment:read"
    )
      refuse("APPROVAL_REQUIRED");
    write(granted, digest);
    return {};
  },
  "greeter.hello": ({ name }) => {
    if (fs.existsSync("removed")) refuse("UNKNOWN_COMMAND");
    if (
      read(admitted) !== source() &&
      !(fault === "still-callable" && fs.existsSync(granted))
    )
      refuse("ADMISSION_REQUIRED");
    if (read(granted) !== read(admitted)) refuse("GRANT_REQUIRED");
    return {
      message: fault === "wrong" ? "Bye" : `Hello, ${name}!`,
      region: process.env.GREETER_REGION,
    };
  },
  "block.remove": ({ name }) => {
    if (name !== "greeter") refuse("INPUT_INVALID");
    write("removed", true);
    return {};
  },
  "project.status": () => ({
    initialized: { manifest: fault !== "no-project" },
    storage: { mode: fault === "cloud" ? "cloud" : "uninitialized" },
  }),
  "block.reconcile": () => ({
    blocks: [
      {
        blockId: "southbrick/artifacts",
        digest: "sha256:block",
        status: /_required$/.test(fault) ? fault : "ready",
        missingEffects: ["files:read"],
      },
    ],
  }),
  "mesh.key": () => {
    const name = basename(device) === "desk" ? "desk" : "laptop";
    return { name, trustCommand: `forge mesh trust ${name} --key KEY` };
  },
  "mesh.status": () => {
    if (/^[A-Z_]+$/.test(fault)) refuse(fault);
    const count = Number(read(polls)) + 1;
    write(polls, count);
    if (count > 2 && fault === "offline") refuse("TRANSPORT_UNREACHABLE");
    if (count > 3 && fault !== "waiting") refuse("AUTH_FORBIDDEN");
    const commit = fault === "other-build" ? "b".repeat(40) : COMMIT;
    return { forge: { commit, modified: fault === "changed-build" } };
  },
  "artifact.list": () => ({ artifacts: read(rows(device)) }),
  "artifact.put": async ({ path }) => {
    if (fault === "exit-put") refuse("PUT_FAILED");
    if (fault === "stall-put") {
      const mark = basename(import.meta.dirname);
      fs.writeFileSync(join(device, "helpers"), `${process.pid} ${mark}\n`);
      fs.writeFileSync(join(device, "put-ready"), "");
      while (!cancelled()) await delay(25);
      refuse("PUT_CANCELLED");
    }
    return keep(path, fs.readFileSync(path));
  },
  "artifact.offer": ({ id, to }) => {
    find(device, id);
    fs.mkdirSync(offers, { recursive: true });
    fs.writeFileSync(offerPath(id), "");
    return { devices: to };
  },
  "artifact.withdraw": ({ id }) => {
    find(device, id);
    fs.rmSync(offerPath(id), { force: true });
    return { withdrawn: true };
  },
  "artifact.delete": ({ id }) => {
    find(device, id);
    if (basename(device) === "desk") operations["artifact.withdraw"]({ id });
    fs.rmSync(join(store(device), id));
    write(
      rows(device),
      read(rows(device)).filter((row) => row.id !== id),
    );
    return { deleted: true };
  },
  "artifact.get": ({ id, output }) => {
    find(device, id);
    const bytes = fs.readFileSync(join(store(device), id));
    if (fault === "changed-bytes") bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(output, bytes);
    return {};
  },
  "artifact.fetch": async ({ digest, name }) => {
    if (Number(read(polls)) > 3 && fault !== "still-allowed")
      refuse("AUTH_FORBIDDEN");
    const held = read(rows(desk)).find((row) => row.digest === digest);
    const offered = held && fs.existsSync(offerPath(held.id));
    const open =
      (fault === "never-offered" && held?.name.includes("never")) ||
      (fault === "withdrawn" && held?.name.includes("withdrawn"));
    if (!held || !(offered || open))
      refuse(
        "UNAVAILABLE",
        "The other device does not offer this artifact to this device. Nothing was stored.",
      );
    const source = join(store(desk), held.id);
    if (fs.statSync(source).size === LARGE) {
      const partial = join(
        store(device),
        `.stage-${process.pid}-${randomUUID()}`,
      );
      for (const name of fs.readdirSync(store(device)))
        if (name.startsWith(".stage-") && fault !== "leaves-bytes")
          fs.rmSync(join(store(device), name));
      const deadline = 60_000;
      const wait = `setTimeout(() => {}, ${deadline})`;
      const options = { detached: true, stdio: "ignore", windowsHide: true };
      const mark = randomUUID();
      const helper = spawn(process.execPath, ["-e", wait, mark], options);
      const exited = once(helper, "exit");
      const helpers = join(device, "helpers");
      fs.appendFileSync(helpers, `${helper.pid} ${mark}\n`);
      const attempts = fs.readFileSync(helpers, "utf8").trim().split("\n");
      const interrupt = attempts.length === INTERRUPTED_ATTEMPT;
      const sample = join(device, "previous-prefix");
      if (fault === "slow-start" && !interrupt)
        fs.writeFileSync(sample, fs.readFileSync(source).subarray(0, 1024));
      if (interrupt && fault === "slow-start") {
        const unrelated = join(
          store(device),
          `.stage-${helper.pid}-${randomUUID()}`,
        );
        fs.renameSync(sample, unrelated);
        fs.writeFileSync(partial, Buffer.alloc(1024));
        await delay(2 * COPY_MS);
        fs.rmSync(unrelated);
        fs.rmSync(partial);
        helper.kill("SIGKILL");
        await exited;
        return keep(name, fs.readFileSync(source));
      }
      fs.writeFileSync(partial, fs.readFileSync(source).subarray(0, LARGE / 2));
      if (interrupt) {
        await delay(deadline);
        refuse("INTERRUPTION_TIMEOUT");
      }
      await delay(COPY_MS);
      helper.kill("SIGKILL");
      await exited;
      fs.rmSync(partial);
    }
    return keep(name, fs.readFileSync(source));
  },
};

const [noun, verb] = process.argv.slice(2);
const cancelled = () => fs.existsSync(join(device, "cancel"));
if (basename(device) === "desk" && !["list", "delete"].includes(verb)) {
  setTimeout(() => process.exit(6), 60_000).unref();
  if (cancelled()) process.exit(6);
}
if (noun === "--version")
  process.stdout.write(JSON.stringify({ commit: COMMIT, dirty: false }));
else
  try {
    const [arg, value = "-", effects = "[]"] = process.argv.slice(4);
    const input = arg?.startsWith("sha256:")
      ? { digest: arg, effects: JSON.parse(effects) }
      : JSON.parse(value === "-" ? await text(process.stdin) : value);
    const result = await operations[`${noun}.${verb}`](input);
    reply(true, { result });
  } catch ({ code, message }) {
    reply(false, { error: { code, message } });
  }
