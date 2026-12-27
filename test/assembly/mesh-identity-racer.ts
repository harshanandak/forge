import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";

const [deviceRoot, ready, go] = process.argv.slice(2) as [
  string,
  string,
  string,
];
writeFileSync(ready, "");
while (!existsSync(go)) await wait(1);
const key = await meshIdentity(deviceRoot).acquire();
process.stdout.write(key.publicKeyPem());
