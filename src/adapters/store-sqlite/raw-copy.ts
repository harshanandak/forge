import { rawStoreReply } from "./file-ops.ts";

const [path = "", copy] = process.argv.slice(2);
process.stdout.write(rawStoreReply(path, copy));
