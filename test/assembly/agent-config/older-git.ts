import { spyOn } from "bun:test";
import * as processes from "../../../src/adapters/process/index.ts";

export function olderGit() {
  const create = processes.createProcessPort;
  const calls: string[][] = [];
  const spy = spyOn(processes, "createProcessPort").mockImplementation(
    (options) => {
      const port = create(options);
      return {
        ...port,
        run(command, args, settings) {
          calls.push([...args]);
          return port.run(
            command,
            args.map((arg) =>
              arg === "--no-lazy-fetch" ? "--unknown-fixture-option" : arg,
            ),
            settings,
          );
        },
      };
    },
  );
  return {
    calls,
    [Symbol.dispose]() {
      spy.mockRestore();
    },
  };
}
