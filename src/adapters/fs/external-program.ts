import { Buffer } from "node:buffer";
import { basename, join } from "node:path";
import type { ExternalProgramHost } from "../../ports/external-program.ts";
import type { ProcessPort } from "../../ports/process.ts";
import {
  createPrivateRunDirectory,
  readPrivateText,
  removePrivateTree,
  removePrivateTreeNow,
  writePrivateTextAtomic,
} from "./durable-io.ts";
import { envValue } from "../../contract/env-value.ts";

export function createExternalProgramHost(options: {
  readonly process: ProcessPort;
  readonly node: string | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly privateRoot: string;
}): ExternalProgramHost {
  const { env, privateRoot } = options;
  const variable = (name: string) => envValue(env, name, process.platform);
  const systemRoot = variable("SystemRoot");
  return {
    process: options.process,
    node: options.node,
    systemEnvironment:
      process.platform === "win32" && systemRoot
        ? { SystemRoot: systemRoot }
        : {},
    variable,
    copy(name, text) {
      const directory = createPrivateRunDirectory(privateRoot);
      try {
        const path = join(directory, basename(name));
        writePrivateTextAtomic(path, text);
        const read = readPrivateText(directory, path, Buffer.byteLength(text));
        const close = () => removePrivateTree(directory);
        const value = { directory, path, text: read };
        return { ownership: "owned", value, close };
      } catch (error) {
        removePrivateTreeNow(directory);
        throw error;
      }
    },
  };
}
