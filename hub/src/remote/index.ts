import type {
  CreateDoorbell,
  CreateRemoteHandler,
  RunAdminCommand,
} from "../contract/runtime.ts";
import { adminWith } from "./admin.ts";

function notBuilt(): never {
  throw new Error("not_built");
}

export const createRemoteHandler: CreateRemoteHandler = notBuilt;
export const createDoorbell: CreateDoorbell = notBuilt;
export { hashSecret } from "./auth.ts";
export const runAdminCommand: RunAdminCommand = (argv, deps) =>
  argv[0] === "inbox" || argv[0] === "send"
    ? notBuilt()
    : adminWith(argv, deps);
