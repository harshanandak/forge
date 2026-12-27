import { existsSync, writeFileSync } from "node:fs";
import { openProject } from "./block-source-note.fixture.ts";

const [root, deviceRoot, ready, go] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
];
const project = openProject(root, deviceRoot);
project.use({ package: process.argv[6]! });
writeFileSync(ready, "");
while (!existsSync(go)) await Bun.sleep(1);
const reply = await project.call("notes.save-device", {
  key: "race",
  text: process.argv[6],
});
process.stdout.write(JSON.stringify(reply));
