import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import * as io from "../../src/adapters/fs/durable-io.ts";
import type { DeviceConnection } from "../../src/assembly/artifact-transfer/connect.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { answerMove, moveFile } from "../../src/assembly/mesh-move.ts";
import {
  devices,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "./mesh-devices.ts";

for (const fault of [
  "copySync",
  "copyReplaceSync",
  "moveSync",
  "linkSync",
  "syncRemove",
  "sourceSync",
  "copyCleanup",
  "moveCleanup",
  "moveOff",
  "linkFolder",
  "same",
  "hard",
  "race",
  "changed",
  "off",
  "untrust",
  "abort",
  "unsupported",
  "digest",
  "remove",
  "replaced",
  "targetChanged",
  "lost",
  "cross",
  "folder",
  "missing",
  "before",
  ...(process.platform === "win32"
    ? ["device", "drive", "namespace"]
    : ["link", "follow", "alias", "pipe"]),
]) {
  test(
    "remote file publication during " + fault,
    async () => {
      const fleet = devices();
      const { root } = fleet.device("desk");
      const publicKey = generateKeyPairSync("ed25519").publicKey;
      const peer = { nodeId: "laptop", role: "worker" as const, publicKey };
      const config = {
        v: 1,
        enabled: true,
        nodeId: "desk",
        role: "hub",
        files: true,
        peers: [
          {
            nodeId: peer.nodeId,
            role: peer.role,
            publicKeyPem: publicKey.export({ format: "pem", type: "spki" }),
          },
        ],
      };
      const controller = new AbortController();
      const folder = join(fleet.folder, "out");
      const from = join(fleet.folder, "source");
      const to = join(folder, "target");
      const data = Buffer.alloc(131073, 19);
      let writes = 0;
      const cross = [
        "moveSync",
        "syncRemove",
        "moveCleanup",
        "moveOff",
        "digest",
        "cross",
        "replaced",
        "targetChanged",
      ].includes(fault);
      const handle = answerMove(root, {
        link(a, b, warn) {
          if (cross) throw Object.assign(new Error(), { code: "EXDEV" });
          io.publishExclusive(a, b);
          if (fault === "linkSync" && b === to) warn?.();
        },
        remove(path, warn) {
          if (fault === "remove" || fault === "syncRemove")
            throw Object.assign(new Error(), { code: "EACCES" });
          io.removeDurable(path);
          if (fault === "sourceSync") warn?.();
        },
        prepare(path, replace, protect, retry, warn) {
          const out = io.destination(
            path,
            replace,
            protect,
            retry,
            warn,
            fault === "unsupported"
              ? () => {
                  throw Object.assign(new Error(), { code: "ENOTSUP" });
                }
              : fault === "linkFolder"
                ? () => {
                    throw Object.assign(new Error(), { code: "EISDIR" });
                  }
                : undefined,
            undefined,
            fault.includes("Sync") || fault === "syncRemove"
              ? () => {
                  throw new Error();
                }
              : undefined,
          );
          return {
            ...out,
            write(chunk) {
              writes++;
              if (fault === "digest") chunk.fill(0);
              out.write(chunk);
              if (fault === "changed") writeFileSync(from, "changed");
              if (fault === "off" || fault === "moveOff")
                writeMeshNodeConfig(root, { ...config, files: false });
              if (fault === "untrust")
                writeMeshNodeConfig(root, { ...config, peers: [] });
              if (fault === "abort") controller.abort();
            },
            finish(check) {
              if (fault === "race") writeFileSync(to, "old");
              const result = out.finish(check);
              if (fault.endsWith("Cleanup")) throw new Error();
              if (fault === "replaced") writeFileSync(from, "replacement");
              if (fault === "targetChanged") writeFileSync(to, "old");
              return result;
            },
          };
        },
      });
      const connect: DeviceConnection = async (_name, signal, use) => {
        if (fault === "before") throw new Error();
        return use({
          async exchange(packet) {
            const reply = await handle(packet, peer, signal);
            if (
              fault === "lost" &&
              Buffer.from(reply).toString().startsWith("ok ")
            )
              throw new Error();
            return reply;
          },
        });
      };
      try {
        writeMeshNodeConfig(root, config);
        mkdirSync(folder);
        writeFileSync(from, data);
        const alias = join(fleet.folder, "alias");
        if (fault === "pipe") execFileSync("mkfifo", [alias]);
        if (fault === "hard") linkSync(from, to);
        if (fault === "alias") symlinkSync(from, to);
        if (["follow", "link"].includes(fault)) symlinkSync(from, alias);
        const replace = ![
          "copySync",
          "linkSync",
          "linkFolder",
          "race",
          "unsupported",
          "lost",
          "cross",
          "follow",
        ].includes(fault);
        if (replace && !io.inspect(to)) writeFileSync(to, "old");
        const move =
          cross ||
          ["linkSync", "sourceSync", "hard", "link", "remove", "lost"].includes(
            fault,
          );
        const run = () =>
          moveFile(
            connect,
            controller.signal,
            {
              name: "desk",
              from: ["follow", "link"].includes(fault)
                ? alias
                : ["missing", "pipe"].includes(fault)
                  ? alias
                  : from,
              to:
                fault === "drive"
                  ? to.slice(0, 2)
                  : fault === "namespace"
                    ? "//?/GLOBALROOT/Device/NamedPipe/x"
                    : fault === "same"
                      ? from
                      : fault === "folder"
                        ? folder
                        : fault === "device"
                          ? "NUL"
                          : to,
              replace,
            },
            move,
          );
        if (fault.endsWith("Sync")) {
          const result = await run();
          expect(result.path).toBe(to);
          expect(result.warning).toContain("power cut");
          if (move) expect(result.warning).toContain("Source removed");
          expect(io.inspect(from) !== undefined).toBe(!move);
          expect(readFileSync(to)).toEqual(data);
          return;
        }
        if (fault === "syncRemove") {
          await expect(run()).rejects.toThrow(
            /Destination published.*Source removal unconfirmed.*power cut/,
          );
          expect(readFileSync(from)).toEqual(data);
          expect(readFileSync(to)).toEqual(data);
          return;
        }
        if (["cross", "follow"].includes(fault)) {
          expect(await run()).toEqual({ bytes: data.length });
          expect(io.inspect(from) !== undefined).toBe(!cross);
          expect(readFileSync(to)).toEqual(data);
          return;
        }
        const reasons: Record<string, string> = {
          drive: "full file name",
          namespace: "Name not allowed",
          copyCleanup: "Destination published",
          moveCleanup: "Destination published",
          moveOff: "turned off",
          linkFolder: "full file name",
          same: "same file",
          hard: "same file",
          alias: "same file",
          link: "symbolic link",
          race: "--replace",
          changed: "changed",
          off: "turned off",
          untrust: "turned off",
          abort: "Not done",
          unsupported: "cannot protect",
          digest: "verification",
          remove: "Destination published",
          replaced: "Destination published",
          lost: "Outcome unknown",
          folder: "full file name",
          targetChanged: "Destination published",
          pipe: "regular file",
          missing: "not found",
          device: "Name not allowed",
          before: "Not done",
        };
        await expect(run()).rejects.toThrow(reasons[fault]!);
        if (["moveOff", "changed", "off", "untrust", "abort"].includes(fault))
          expect(writes).toBe(1);
        if (fault === "lost") {
          expect(io.inspect(from)).toBeUndefined();
          await expect(run()).rejects.toThrow("not found");
        } else if (fault === "replaced" || fault === "changed")
          expect(readFileSync(from, "utf8")).toBe(
            fault === "changed" ? "changed" : "replacement",
          );
        else expect(readFileSync(from)).toEqual(data);
        if (fault === "unsupported" || fault === "linkFolder")
          expect(readdirSync(folder)).toEqual([]);
        else {
          expect(readdirSync(folder)).toEqual(["target"]);
          expect(readFileSync(to)).toEqual(
            [
              "copyCleanup",
              "moveCleanup",
              "alias",
              "hard",
              "remove",
              "replaced",
              "lost",
            ].includes(fault)
              ? data
              : Buffer.from("old"),
          );
        }
      } finally {
        fleet.remove();
      }
    },
    10000,
  );
}
